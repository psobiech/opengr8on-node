/**
 * @file clu_shim.c
 * @brief Lua 5.3 VM for the vCLU Lua worker (WebAssembly), the C pieces the firmware's
 *        components/clu_lua/clu_lua.c provides around the VM.
 *
 * One VM per module instance (static state). The JS side (src/vclu/runtime/lua-wasm/LuaVm.ts)
 * implements the host imports (host.js) and registers the __clu functions; every __clu function
 * is the same trampoline, which marshals its arguments and results in the format below and calls
 * host_call().
 *
 * Value format (little endian), shared with LuaValueCodec.ts:
 *   0 nil | 1 false | 2 true | 3 integer: i64 | 4 number: f64 | 5 string: u32 length, bytes
 *   6 table: u32 n, n values (array part 1..n), u32 m, m key/value pairs (the rest)
 *   7 object (Lua -> host only): name, class, sn, hwType, ip, channel, module name as 7 values
 *     (nil when absent); sent for a table with a string _name and a number _class (OBJECT:new)
 * Arguments: u32 count, values. Results: u8 status (0 ok, 1 error), then u32 count, values for
 * ok, or one string value (the error message) for error. Tables nest at most MAX_DEPTH deep;
 * functions, userdata and threads are rejected with a Lua error naming the __clu function.
 *
 * Deviations from the TODO.md 2.4 spec, both simpler for the same behaviour:
 * - host_call hands back a malloc'd result buffer instead of failing with -1 for a retry with a
 *   larger one: a retry would run the host function twice.
 * - No clu_vm_request_unwind(): the unwind request is the host flag read by host_unwind_requested()
 *   (SharedArrayBuffer word), checked by the count hook.
 */
#define _GNU_SOURCE
#include <emscripten.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "clu_tz.h"
#include "lauxlib.h"
#include "lua.h"
#include "lualib.h"

#define HOOK_INSTRUCTIONS 10000 // count hook period, as firmware HOOK_INSNS
#define MAX_DEPTH         8
#define ERROR_CAPACITY    1024

enum {
    TAG_NIL = 0,
    TAG_FALSE = 1,
    TAG_TRUE = 2,
    TAG_INTEGER = 3,
    TAG_NUMBER = 4,
    TAG_STRING = 5,
    TAG_TABLE = 6,
    TAG_OBJECT = 7,
};

enum { RESULT_OK = 0, RESULT_ERROR = 1 };

/** @brief Bytes held by the Lua state; growth past the limit fails (firmware psram_alloc). */
typedef struct {
    size_t used;
    size_t limit;
} memory_budget_t;

typedef struct {
    uint8_t *data;
    size_t length;
    size_t capacity;
    bool out_of_memory;
} byte_buffer_t;

typedef struct {
    const uint8_t *data;
    size_t length;
    size_t position;
} byte_reader_t;

/** @brief One req: call (firmware req_t, without the cross-task handoff). */
typedef struct {
    const char *expression;
    const char *from_address;
    char *output;
    size_t capacity;
} evaluation_t;

static lua_State *s_main_state;
static lua_State *s_running_thread; // thread inside a __clu call, for a nested clu_vm_eval
static memory_budget_t s_memory;
static char s_last_error[ERROR_CAPACITY];
static bool s_evaluation_active;
static double s_evaluation_deadline_ms;
static int s_evaluation_limit_ms;

extern double host_monotonic_ms(void);
extern int host_unwind_requested(void);
extern int host_call(int function_id, const uint8_t *arguments, int arguments_length, uint8_t **result);

static void *limited_alloc(void *user_data, void *pointer, size_t old_size, size_t new_size);
static int panic_handler(lua_State *L);
static void count_hook(lua_State *L, lua_Debug *debug_info);
static int setup_protected(lua_State *L);
static int protected_status(lua_State *L, int call_status);
static int evaluate_protected(lua_State *L);
static int host_function_trampoline(lua_State *L);
static const char *encode_value(lua_State *L, int index, byte_buffer_t *buffer, int depth);
static bool decode_value(lua_State *L, byte_reader_t *reader, int depth);
static bool read_u32(byte_reader_t *reader, uint32_t *value);
static bool get_clu_table(lua_State *L);

// ---------------------------------------------------------------------------
// Exported API (LuaVm.ts)
// ---------------------------------------------------------------------------

/** @brief Create the VM: limited allocator, standard libraries, count hook, empty __clu table. */
EMSCRIPTEN_KEEPALIVE int clu_vm_new(unsigned memory_limit_bytes)
{
    if (s_main_state) {
        strlcpy(s_last_error, "VM already open", sizeof s_last_error);
        return -1;
    }
    s_memory = (memory_budget_t){.used = 0, .limit = memory_limit_bytes};
    lua_State *L = lua_newstate(limited_alloc, &s_memory);
    if (!L) {
        strlcpy(s_last_error, "cannot create Lua state", sizeof s_last_error);
        return -1;
    }
    lua_atpanic(L, panic_handler);
    lua_sethook(L, count_hook, LUA_MASKCOUNT, HOOK_INSTRUCTIONS); // coroutines inherit it
    lua_pushcfunction(L, setup_protected);
    if (protected_status(L, lua_pcall(L, 0, 0, 0)) != 0) {
        lua_close(L);
        return -1;
    }
    s_main_state = L;
    return 0;
}

/** @brief Run the prelude's close hooks (__shutdown: storage flush), then close the VM. */
EMSCRIPTEN_KEEPALIVE void clu_vm_close(void)
{
    lua_State *L = s_main_state;
    if (!L) {
        return;
    }
    lua_sethook(L, NULL, 0, 0); // the unwind hook would abort the close hooks at once
    if (lua_getglobal(L, "__shutdown") == LUA_TFUNCTION) {
        protected_status(L, lua_pcall(L, 0, 0, 0));
    }
    lua_close(L);
    s_main_state = NULL;
    s_running_thread = NULL;
}

/** @brief __clu[name] = trampoline calling host function @p function_id. */
EMSCRIPTEN_KEEPALIVE int clu_vm_register_function(const char *name, int function_id)
{
    lua_State *L = s_main_state;
    if (!L || !get_clu_table(L)) {
        return -1;
    }
    lua_pushinteger(L, function_id);
    lua_pushstring(L, name);
    lua_pushcclosure(L, host_function_trampoline, 2);
    lua_setfield(L, -2, name);
    lua_pop(L, 1);
    return 0;
}

/** @brief __clu[name] = decoded value (root, sn, gate, storage). */
EMSCRIPTEN_KEEPALIVE int clu_vm_set_clu_field(const char *name, const uint8_t *value, int value_length)
{
    lua_State *L = s_main_state;
    if (!L || !get_clu_table(L)) {
        return -1;
    }
    byte_reader_t reader = {.data = value, .length = (size_t)value_length};
    if (!decode_value(L, &reader, 0) || reader.position != reader.length) {
        lua_pop(L, 1);
        strlcpy(s_last_error, "malformed value", sizeof s_last_error);
        return -1;
    }
    lua_setfield(L, -2, name);
    lua_pop(L, 1);
    return 0;
}

/** @brief Load (text only) and run a chunk: prelude, objects, extensions. */
EMSCRIPTEN_KEEPALIVE int clu_vm_run_chunk(const char *source, int length, const char *chunk_name)
{
    lua_State *L = s_main_state;
    if (!L) {
        return -1;
    }
    int status = luaL_loadbufferx(L, source, (size_t)length, chunk_name, "t");
    if (status == LUA_OK) {
        status = lua_pcall(L, 0, 0, 0);
    }
    return protected_status(L, status);
}

/** @brief Load (text only: bytecode is not verified) and run a boot script: MAIN.LUA, EMERGNCY.LUA. */
EMSCRIPTEN_KEEPALIVE int clu_vm_run_file(const char *path)
{
    lua_State *L = s_main_state;
    if (!L) {
        return -1;
    }
    int status = luaL_loadfilex(L, path, "t");
    if (status == LUA_OK) {
        status = lua_pcall(L, 0, 0, 0);
    }
    return protected_status(L, status);
}

EMSCRIPTEN_KEEPALIVE const char *clu_vm_last_error(void)
{
    return s_last_error;
}

/**
 * @brief One req: call (firmware exec_request): `return <expression>` or the statement, the
 *        tostring of the first result ("nil" if none or on error) into @p output.
 *
 * Runs on the thread inside the current __clu call when nested in SYSTEM.Loop; keeps that
 * thread's hook state. A script past @p time_limit_ms is aborted with a Lua error, the VM keeps
 * running. @return 0, or 1 on error (clu_vm_last_error()).
 */
EMSCRIPTEN_KEEPALIVE int clu_vm_eval(const char *expression, const char *from_address, char *output, int capacity,
                                     int time_limit_ms)
{
    lua_State *L = s_running_thread ? s_running_thread : s_main_state;
    if (!L || capacity <= 0) {
        return 1;
    }
    size_t expression_length = strlen(expression);
    char *trimmed_expression = malloc(expression_length + 1);
    if (!trimmed_expression) {
        strlcpy(output, "nil", (size_t)capacity);
        return 1;
    }
    memcpy(trimmed_expression, expression, expression_length + 1);
    while (expression_length &&
           (trimmed_expression[expression_length - 1] == '\r' || trimmed_expression[expression_length - 1] == '\n')) {
        trimmed_expression[--expression_length] = 0;
    }
    evaluation_t evaluation = {
        .expression = trimmed_expression, .from_address = from_address, .output = output, .capacity = (size_t)capacity};

    lua_Hook previous_hook = lua_gethook(L);
    int previous_mask = lua_gethookmask(L), previous_count = lua_gethookcount(L);
    bool previous_active = s_evaluation_active;
    double previous_deadline_ms = s_evaluation_deadline_ms;
    int previous_limit_ms = s_evaluation_limit_ms;
    s_evaluation_active = true;
    s_evaluation_limit_ms = time_limit_ms;
    s_evaluation_deadline_ms = host_monotonic_ms() + time_limit_ms;
    lua_sethook(L, count_hook, LUA_MASKCOUNT, HOOK_INSTRUCTIONS);
    lua_pushcfunction(L, evaluate_protected);
    lua_pushlightuserdata(L, &evaluation);
    int status = protected_status(L, lua_pcall(L, 1, 0, 0));
    s_evaluation_active = previous_active;
    s_evaluation_deadline_ms = previous_deadline_ms;
    s_evaluation_limit_ms = previous_limit_ms;
    if (!host_unwind_requested()) {
        lua_sethook(L, previous_hook, previous_mask, previous_count);
    }
    free(trimmed_expression);
    if (status != 0) {
        strlcpy(output, "nil", (size_t)capacity);
        return 1;
    }
    return 0;
}

EMSCRIPTEN_KEEPALIVE int clu_vm_set_zone(const char *posix_rule)
{
    if (clu_tz_set_zone(posix_rule) != 0) {
        snprintf(s_last_error, sizeof s_last_error, "unsupported time zone rule: %s", posix_rule);
        return -1;
    }
    return 0;
}

// ---------------------------------------------------------------------------
// VM internals
// ---------------------------------------------------------------------------

static void *limited_alloc(void *user_data, void *pointer, size_t old_size, size_t new_size)
{
    memory_budget_t *budget = user_data;
    size_t old_bytes = pointer ? old_size : 0; // pointer == NULL: old_size is a type tag
    if (new_size == 0) {
        free(pointer);
        budget->used -= old_bytes;
        return NULL;
    }
    // Growth past the budget fails; Lua then runs an emergency GC and retries, else raises
    // "not enough memory". Shrinking must never fail.
    if (new_size > old_bytes && budget->used - old_bytes + new_size > budget->limit) {
        return NULL;
    }
    void *allocation = realloc(pointer, new_size);
    if (allocation) {
        budget->used = budget->used - old_bytes + new_size;
    }
    return allocation;
}

static int panic_handler(lua_State *L)
{
    fprintf(stderr, "[lua] PANIC: %s\n", lua_tostring(L, -1));
    return 0;
}

static void unwind_hook(lua_State *L, lua_Debug *debug_info);

/**
 * @brief Every HOOK_INSTRUCTIONS: unwind on request (reload / halt), and enforce the req: time
 *        limit while a clu_vm_eval runs.
 */
static void count_hook(lua_State *L, lua_Debug *debug_info)
{
    (void)debug_info;
    if (host_unwind_requested()) {
        lua_sethook(L, unwind_hook, LUA_MASKCOUNT, 1);
        luaL_error(L, "reload");
    }
    if (s_evaluation_active && host_monotonic_ms() > s_evaluation_deadline_ms) {
        luaL_error(L, "req: time limit (%d ms) exceeded", s_evaluation_limit_ms);
    }
}

/** @brief Raise on every instruction: escapes every pcall (firmware reload_hook). */
static void unwind_hook(lua_State *L, lua_Debug *debug_info)
{
    (void)debug_info;
    luaL_error(L, "reload");
}

/** @brief lua_pcall body of clu_vm_new: standard libraries and the empty __clu table. */
static int setup_protected(lua_State *L)
{
    luaL_openlibs(L);
    lua_newtable(L);
    lua_setglobal(L, "__clu");
    return 0;
}

/** @brief On error, move the message on top of the stack into s_last_error and pop it. */
static int protected_status(lua_State *L, int call_status)
{
    if (call_status == LUA_OK) {
        s_last_error[0] = 0;
        return 0;
    }
    const char *message = lua_tostring(L, -1);
    strlcpy(s_last_error, message ? message : "(non-string error)", sizeof s_last_error);
    lua_pop(L, 1);
    return call_status;
}

/** @brief lua_pcall body of clu_vm_eval (firmware req_protected). */
static int evaluate_protected(lua_State *L)
{
    evaluation_t *evaluation = lua_touserdata(L, 1);
    size_t expression_length = strlen(evaluation->expression);

    lua_pushstring(L, evaluation->from_address);
    lua_setglobal(L, "__req_from");

    lua_pushliteral(L, "return ");
    lua_pushstring(L, evaluation->expression);
    lua_concat(L, 2);
    size_t code_length;
    const char *code = lua_tolstring(L, -1, &code_length);
    int load_status = luaL_loadbufferx(L, code, code_length, "=req", "t");
    lua_remove(L, -2);
    if (load_status != LUA_OK) {
        lua_pop(L, 1);
        if (luaL_loadbufferx(L, evaluation->expression, expression_length, "=req", "t") != LUA_OK) {
            return lua_error(L); // statement, not expression: neither loads
        }
    }
    int base = lua_gettop(L) - 1;
    lua_call(L, 0, LUA_MULTRET);
    if (lua_gettop(L) > base) {
        strlcpy(evaluation->output, luaL_tolstring(L, base + 1, NULL), evaluation->capacity);
    } else {
        strlcpy(evaluation->output, "nil", evaluation->capacity);
    }
    return 0;
}

/** @brief Push __clu; false (nothing pushed) once it was removed from the globals. */
static bool get_clu_table(lua_State *L)
{
    if (lua_getglobal(L, "__clu") != LUA_TTABLE) {
        lua_pop(L, 1);
        strlcpy(s_last_error, "__clu is not available", sizeof s_last_error);
        return false;
    }
    return true;
}

static void buffer_put(byte_buffer_t *buffer, const void *bytes, size_t length);

/**
 * @brief Every __clu function: arguments to the host, results back (upvalues: function id, name).
 */
static int host_function_trampoline(lua_State *L)
{
    int function_id = (int)lua_tointeger(L, lua_upvalueindex(1));
    const char *function_name = lua_tostring(L, lua_upvalueindex(2));
    int argument_count = lua_gettop(L);

    byte_buffer_t arguments = {0};
    uint32_t encoded_count = (uint32_t)argument_count;
    buffer_put(&arguments, &encoded_count, sizeof encoded_count);
    for (int i = 1; i <= argument_count; i++) {
        const char *encode_error = encode_value(L, i, &arguments, 0);
        if (encode_error || arguments.out_of_memory) {
            free(arguments.data);
            return luaL_error(L, "__clu.%s: argument %d: %s", function_name, i,
                              encode_error ? encode_error : "out of memory");
        }
    }

    lua_State *previous_thread = s_running_thread;
    s_running_thread = L;
    uint8_t *host_result = NULL;
    int host_result_length = host_call(function_id, arguments.data, (int)arguments.length, &host_result);
    s_running_thread = previous_thread;
    free(arguments.data);
    if (host_result_length < 0 || !host_result) {
        free(host_result);
        return luaL_error(L, "__clu.%s: no host result", function_name);
    }

    // Decode from a Lua-owned copy: a Lua error while decoding (out of memory) cannot leak it.
    uint8_t *result_copy = lua_newuserdata(L, (size_t)host_result_length + 1);
    memcpy(result_copy, host_result, (size_t)host_result_length);
    free(host_result);
    byte_reader_t reader = {.data = result_copy, .length = (size_t)host_result_length};
    if (reader.length < 1) {
        return luaL_error(L, "__clu.%s: malformed host result", function_name);
    }
    uint8_t status = reader.data[reader.position++];
    if (status == RESULT_ERROR) {
        if (!decode_value(L, &reader, 0)) {
            return luaL_error(L, "__clu.%s: malformed host error", function_name);
        }
        return lua_error(L);
    }
    uint32_t result_count;
    if (status != RESULT_OK || !read_u32(&reader, &result_count) || result_count > 255 ||
        !lua_checkstack(L, (int)result_count)) {
        return luaL_error(L, "__clu.%s: malformed host result", function_name);
    }
    for (uint32_t i = 0; i < result_count; i++) {
        if (!decode_value(L, &reader, 0)) {
            return luaL_error(L, "__clu.%s: malformed host result", function_name);
        }
    }
    return (int)result_count;
}

// ---------------------------------------------------------------------------
// Value codec (C side of LuaValueCodec.ts)
// ---------------------------------------------------------------------------

static bool is_object(lua_State *L, int index);
static const char *encode_object(lua_State *L, int index, byte_buffer_t *buffer);
static const char *encode_table(lua_State *L, int index, byte_buffer_t *buffer, int depth);

/** @brief Append the value at @p index. @return NULL, or why it cannot be passed. Never raises. */
static const char *encode_value(lua_State *L, int index, byte_buffer_t *buffer, int depth)
{
    uint8_t tag;
    switch (lua_type(L, index)) {
    case LUA_TNIL:
        tag = TAG_NIL;
        buffer_put(buffer, &tag, 1);
        return NULL;
    case LUA_TBOOLEAN:
        tag = lua_toboolean(L, index) ? TAG_TRUE : TAG_FALSE;
        buffer_put(buffer, &tag, 1);
        return NULL;
    case LUA_TNUMBER:
        if (lua_isinteger(L, index)) {
            int64_t integer_value = (int64_t)lua_tointeger(L, index);
            tag = TAG_INTEGER;
            buffer_put(buffer, &tag, 1);
            buffer_put(buffer, &integer_value, sizeof integer_value);
        } else {
            double number_value = (double)lua_tonumber(L, index);
            tag = TAG_NUMBER;
            buffer_put(buffer, &tag, 1);
            buffer_put(buffer, &number_value, sizeof number_value);
        }
        return NULL;
    case LUA_TSTRING: {
        size_t string_length;
        const char *string_value = lua_tolstring(L, index, &string_length);
        uint32_t encoded_length = (uint32_t)string_length;
        tag = TAG_STRING;
        buffer_put(buffer, &tag, 1);
        buffer_put(buffer, &encoded_length, sizeof encoded_length);
        buffer_put(buffer, string_value, string_length);
        return NULL;
    }
    case LUA_TTABLE:
        if (is_object(L, index)) {
            return encode_object(L, index, buffer);
        }
        if (depth >= MAX_DEPTH) {
            return "tables nested too deep";
        }
        return encode_table(L, index, buffer, depth + 1);
    default:
        return "cannot pass a function, userdata or thread";
    }
}

static int push_raw_field(lua_State *L, int table_index, const char *key);
static void encode_scalar_or_nil(lua_State *L, byte_buffer_t *buffer);

/** @brief An OBJECT:new table: string _name and number _class (raw fields). */
static bool is_object(lua_State *L, int index)
{
    if (!lua_checkstack(L, 2)) {
        return false;
    }
    bool has_name = push_raw_field(L, index, "_name") == LUA_TSTRING;
    lua_pop(L, 1);
    bool has_class = push_raw_field(L, index, "_class") == LUA_TNUMBER;
    lua_pop(L, 1);
    return has_name && has_class;
}

/** @brief Object descriptor: _name, _class, _sn, _hwType, _ip, _channel, _module._name. */
static const char *encode_object(lua_State *L, int index, byte_buffer_t *buffer)
{
    static const char *const fields[] = {"_name", "_class", "_sn", "_hwType", "_ip", "_channel"};
    uint8_t tag = TAG_OBJECT;
    buffer_put(buffer, &tag, 1);
    index = lua_absindex(L, index);
    for (size_t i = 0; i < sizeof fields / sizeof fields[0]; i++) {
        push_raw_field(L, index, fields[i]);
        encode_scalar_or_nil(L, buffer);
        lua_pop(L, 1);
    }
    if (push_raw_field(L, index, "_module") == LUA_TTABLE) {
        push_raw_field(L, -1, "_name");
        encode_scalar_or_nil(L, buffer);
        lua_pop(L, 1);
    } else {
        tag = TAG_NIL;
        buffer_put(buffer, &tag, 1);
    }
    lua_pop(L, 1);
    return NULL;
}

/** @brief Encode the value on top if it is nil, a boolean, number or string; nil otherwise. */
static void encode_scalar_or_nil(lua_State *L, byte_buffer_t *buffer)
{
    int value_type = lua_type(L, -1);
    if (value_type == LUA_TNIL || value_type == LUA_TBOOLEAN || value_type == LUA_TNUMBER ||
        value_type == LUA_TSTRING) {
        encode_value(L, -1, buffer, MAX_DEPTH);
    } else {
        uint8_t tag = TAG_NIL;
        buffer_put(buffer, &tag, 1);
    }
}

/** @brief Push t[key] without metamethods; @return its type. */
static int push_raw_field(lua_State *L, int table_index, const char *key)
{
    table_index = lua_absindex(L, table_index);
    lua_pushstring(L, key);
    return lua_rawget(L, table_index);
}

/** @brief Array part 1..n (n = border), then every other key / value pair. */
static const char *encode_table(lua_State *L, int index, byte_buffer_t *buffer, int depth)
{
    index = lua_absindex(L, index);
    if (!lua_checkstack(L, 3)) {
        return "tables nested too deep";
    }
    uint8_t tag = TAG_TABLE;
    buffer_put(buffer, &tag, 1);
    uint32_t array_count = (uint32_t)lua_rawlen(L, index);
    buffer_put(buffer, &array_count, sizeof array_count);
    for (uint32_t i = 1; i <= array_count; i++) {
        lua_rawgeti(L, index, i);
        const char *encode_error = encode_value(L, -1, buffer, depth);
        lua_pop(L, 1);
        if (encode_error) {
            return encode_error;
        }
    }
    size_t map_count_offset = buffer->length;
    uint32_t map_count = 0;
    buffer_put(buffer, &map_count, sizeof map_count);
    lua_pushnil(L);
    while (lua_next(L, index)) {
        bool in_array_part = lua_isinteger(L, -2) && lua_tointeger(L, -2) >= 1 &&
                             lua_tointeger(L, -2) <= (lua_Integer)array_count;
        if (!in_array_part) {
            const char *encode_error = encode_value(L, -2, buffer, depth);
            if (!encode_error) {
                encode_error = encode_value(L, -1, buffer, depth);
            }
            if (encode_error) {
                lua_pop(L, 2);
                return encode_error;
            }
            map_count++;
        }
        lua_pop(L, 1);
    }
    if (!buffer->out_of_memory) {
        memcpy(buffer->data + map_count_offset, &map_count, sizeof map_count);
    }
    return NULL;
}

static bool read_bytes(byte_reader_t *reader, void *destination, size_t length);

/** @brief Push one decoded value; false (nothing pushed) on malformed input. May raise (memory). */
static bool decode_value(lua_State *L, byte_reader_t *reader, int depth)
{
    uint8_t tag;
    if (!read_bytes(reader, &tag, 1) || !lua_checkstack(L, 3)) {
        return false;
    }
    switch (tag) {
    case TAG_NIL: lua_pushnil(L); return true;
    case TAG_FALSE: lua_pushboolean(L, 0); return true;
    case TAG_TRUE: lua_pushboolean(L, 1); return true;
    case TAG_INTEGER: {
        int64_t integer_value;
        if (!read_bytes(reader, &integer_value, sizeof integer_value)) {
            return false;
        }
        lua_pushinteger(L, (lua_Integer)integer_value);
        return true;
    }
    case TAG_NUMBER: {
        double number_value;
        if (!read_bytes(reader, &number_value, sizeof number_value)) {
            return false;
        }
        lua_pushnumber(L, (lua_Number)number_value);
        return true;
    }
    case TAG_STRING: {
        uint32_t string_length;
        if (!read_u32(reader, &string_length) || string_length > reader->length - reader->position) {
            return false;
        }
        lua_pushlstring(L, (const char *)reader->data + reader->position, string_length);
        reader->position += string_length;
        return true;
    }
    case TAG_TABLE: {
        uint32_t array_count, map_count;
        if (depth >= MAX_DEPTH || !read_u32(reader, &array_count) || array_count > reader->length) {
            return false;
        }
        lua_createtable(L, (int)array_count, 0);
        for (uint32_t i = 1; i <= array_count; i++) {
            if (!decode_value(L, reader, depth + 1)) {
                lua_pop(L, 1);
                return false;
            }
            lua_rawseti(L, -2, i);
        }
        if (!read_u32(reader, &map_count) || map_count > reader->length) {
            lua_pop(L, 1);
            return false;
        }
        for (uint32_t i = 0; i < map_count; i++) {
            if (!decode_value(L, reader, depth + 1)) {
                lua_pop(L, 1);
                return false;
            }
            if (lua_isnil(L, -1) || !decode_value(L, reader, depth + 1)) {
                lua_pop(L, 2);
                return false;
            }
            lua_rawset(L, -3);
        }
        return true;
    }
    default: return false; // TAG_OBJECT travels only from Lua to the host
    }
}

static bool read_u32(byte_reader_t *reader, uint32_t *value)
{
    return read_bytes(reader, value, sizeof *value);
}

static bool read_bytes(byte_reader_t *reader, void *destination, size_t length)
{
    if (length > reader->length - reader->position) {
        return false;
    }
    memcpy(destination, reader->data + reader->position, length);
    reader->position += length;
    return true;
}

/** @brief Append bytes; on allocation failure sets out_of_memory and drops further data. */
static void buffer_put(byte_buffer_t *buffer, const void *bytes, size_t length)
{
    if (buffer->out_of_memory) {
        return;
    }
    if (buffer->length + length > buffer->capacity) {
        size_t new_capacity = buffer->capacity ? buffer->capacity * 2 : 256;
        while (new_capacity < buffer->length + length) {
            new_capacity *= 2;
        }
        uint8_t *grown = realloc(buffer->data, new_capacity);
        if (!grown) {
            buffer->out_of_memory = true;
            return;
        }
        buffer->data = grown;
        buffer->capacity = new_capacity;
    }
    memcpy(buffer->data + buffer->length, bytes, length);
    buffer->length += length;
}
