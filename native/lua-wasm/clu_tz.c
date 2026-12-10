/**
 * @file clu_tz.c
 * @brief CLU time zone: POSIX TZ rules (the firmware's main/clu_time.c TZ[] table) evaluated
 *        here, plus the virtual wall clock behind os.time / os.date.
 *
 * The firmware sets TZ and newlib's localtime() applies it. Emscripten's localtime() follows
 * the Node process zone instead, so loslib.c is compiled with clu_os_time.h and calls the
 * functions below. Supported rule syntax is what the firmware table uses:
 *   std offset [dst [offset] ,Mm.w.d[/time] ,Mm.w.d[/time]]
 * with alphabetic or <quoted> names and [+-]hh[:mm[:ss]] offsets (west of UTC positive, POSIX).
 * The Jn / n day forms and a dst name without rules are rejected (none is in the table).
 */
#define _GNU_SOURCE
#include <ctype.h>
#include <math.h>
#include <stdbool.h>
#include <string.h>
#include <time.h>

#include "clu_tz.h"

#define SECONDS_PER_DAY      86400LL
#define DEFAULT_RULE_TIME    7200L // 02:00 local, POSIX default
#define ZONE_NAME_CAPACITY   16
#define EPOCH_WEEKDAY        4 // 1970-01-01 was a Thursday (0 = Sunday)

/** @brief Mm.w.d/time: weekday (0 = Sunday) of week 1..5 (5 = last) of month 1..12. */
typedef struct {
    int month;
    int week;
    int weekday;
    long time_seconds;
} transition_rule_t;

typedef struct {
    char standard_name[ZONE_NAME_CAPACITY];
    char daylight_name[ZONE_NAME_CAPACITY];
    long standard_gmtoff; // seconds east of UTC (tm_gmtoff sign, opposite to POSIX)
    long daylight_gmtoff;
    bool has_daylight;
    transition_rule_t daylight_start; // in standard local time
    transition_rule_t daylight_end;   // in daylight local time
} zone_t;

static zone_t s_zone = {.standard_name = "UTC"};

extern double host_wall_seconds(void);

static bool parse_name(const char **cursor, char *name);
static bool parse_duration(const char **cursor, long *seconds);
static bool parse_rule(const char **cursor, transition_rule_t *rule);
static bool is_daylight_at(long long utc_seconds);
static void fill_local_time(long long utc_seconds, struct tm *local_time);
static long long days_from_civil(long long year, int month, int day);
static void civil_from_days(long long days, long long *year, int *month, int *day);
static long long floor_divide(long long dividend, long long divisor);

int clu_tz_set_zone(const char *posix_rule)
{
    zone_t parsed = {0};
    const char *cursor = posix_rule;
    long posix_offset;
    if (!parse_name(&cursor, parsed.standard_name) || !parse_duration(&cursor, &posix_offset)) {
        return -1;
    }
    parsed.standard_gmtoff = -posix_offset;
    if (*cursor) {
        if (!parse_name(&cursor, parsed.daylight_name)) {
            return -1;
        }
        parsed.daylight_gmtoff = parsed.standard_gmtoff + 3600;
        if (*cursor && *cursor != ',') {
            if (!parse_duration(&cursor, &posix_offset)) {
                return -1;
            }
            parsed.daylight_gmtoff = -posix_offset;
        }
        if (*cursor++ != ',' || !parse_rule(&cursor, &parsed.daylight_start) || *cursor++ != ',' ||
            !parse_rule(&cursor, &parsed.daylight_end) || *cursor) {
            return -1;
        }
        parsed.has_daylight = true;
    }
    s_zone = parsed;
    return 0;
}

time_t clu_time(time_t *result)
{
    time_t now = (time_t)floor(host_wall_seconds());
    if (result) {
        *result = now;
    }
    return now;
}

struct tm *clu_localtime(const time_t *seconds)
{
    static struct tm local_time;
    fill_local_time((long long)*seconds, &local_time);
    return &local_time;
}

/**
 * @brief Local broken-down time (fields may be out of range) to UTC seconds; normalises the fields.
 *
 * tm_isdst < 0: a time in the spring gap is read as standard time, an ambiguous autumn time as
 * daylight time (its first occurrence).
 */
time_t clu_mktime(struct tm *local_time)
{
    long long year = local_time->tm_year + 1900LL + floor_divide(local_time->tm_mon, 12);
    int month_index = (int)(local_time->tm_mon - floor_divide(local_time->tm_mon, 12) * 12);
    long long local_seconds = (days_from_civil(year, month_index + 1, 1) + local_time->tm_mday - 1) * SECONDS_PER_DAY +
                              local_time->tm_hour * 3600LL + local_time->tm_min * 60LL + local_time->tm_sec;
    long long standard_utc = local_seconds - s_zone.standard_gmtoff;
    long long utc = standard_utc;
    if (s_zone.has_daylight) {
        long long daylight_utc = local_seconds - s_zone.daylight_gmtoff;
        if (local_time->tm_isdst > 0 || (local_time->tm_isdst < 0 && is_daylight_at(daylight_utc))) {
            utc = daylight_utc;
        }
    }
    fill_local_time(utc, local_time);
    return (time_t)utc;
}

/** @brief Zone name: three or more letters, or <quoted> (letters, digits, '+', '-'). */
static bool parse_name(const char **cursor, char *name)
{
    const char *start = *cursor;
    size_t length = 0;
    if (*start == '<') {
        start++;
        while (start[length] && start[length] != '>') {
            if (!isalnum((unsigned char)start[length]) && start[length] != '+' && start[length] != '-') {
                return false;
            }
            length++;
        }
        if (start[length] != '>') {
            return false;
        }
        *cursor = start + length + 1;
    } else {
        while (isalpha((unsigned char)start[length])) {
            length++;
        }
        if (length < 3) {
            return false;
        }
        *cursor = start + length;
    }
    if (length == 0 || length >= ZONE_NAME_CAPACITY) {
        return false;
    }
    memcpy(name, start, length);
    name[length] = 0;
    return true;
}

/** @brief [+-]hh[:mm[:ss]] in seconds. */
static bool parse_duration(const char **cursor, long *seconds)
{
    const char *position = *cursor;
    long sign = 1;
    if (*position == '+' || *position == '-') {
        sign = *position == '-' ? -1 : 1;
        position++;
    }
    long total = 0;
    for (int part = 0; part < 3; part++) {
        if (!isdigit((unsigned char)*position)) {
            return false;
        }
        long value = 0;
        while (isdigit((unsigned char)*position)) {
            value = value * 10 + (*position++ - '0');
            if (value > 1000) {
                return false;
            }
        }
        total += value * (part == 0 ? 3600 : part == 1 ? 60 : 1);
        if (*position != ':') {
            break;
        }
        position++;
    }
    *seconds = sign * total;
    *cursor = position;
    return true;
}

/** @brief Mm.w.d[/time] */
static bool parse_rule(const char **cursor, transition_rule_t *rule)
{
    const char *position = *cursor;
    int fields[3];
    if (*position++ != 'M') {
        return false;
    }
    for (int i = 0; i < 3; i++) {
        if (i > 0 && *position++ != '.') {
            return false;
        }
        if (!isdigit((unsigned char)*position)) {
            return false;
        }
        fields[i] = 0;
        while (isdigit((unsigned char)*position)) {
            fields[i] = fields[i] * 10 + (*position++ - '0');
            if (fields[i] > 12) {
                return false;
            }
        }
    }
    if (fields[0] < 1 || fields[0] > 12 || fields[1] < 1 || fields[1] > 5 || fields[2] > 6) {
        return false;
    }
    rule->month = fields[0];
    rule->week = fields[1];
    rule->weekday = fields[2];
    rule->time_seconds = DEFAULT_RULE_TIME;
    if (*position == '/') {
        position++;
        if (!parse_duration(&position, &rule->time_seconds)) {
            return false;
        }
    }
    *cursor = position;
    return true;
}

static long long rule_local_seconds(long long year, const transition_rule_t *rule);

static bool is_daylight_at(long long utc_seconds)
{
    if (!s_zone.has_daylight) {
        return false;
    }
    long long year;
    int month, day;
    civil_from_days(floor_divide(utc_seconds + s_zone.standard_gmtoff, SECONDS_PER_DAY), &year, &month, &day);
    long long start_utc = rule_local_seconds(year, &s_zone.daylight_start) - s_zone.standard_gmtoff;
    long long end_utc = rule_local_seconds(year, &s_zone.daylight_end) - s_zone.daylight_gmtoff;
    if (start_utc < end_utc) {
        return utc_seconds >= start_utc && utc_seconds < end_utc; // northern hemisphere
    }
    return !(utc_seconds >= end_utc && utc_seconds < start_utc); // southern: DST across new year
}

static int days_in_month(long long year, int month);

/** @brief Local seconds since the epoch (as if UTC) of the rule's transition in @p year. */
static long long rule_local_seconds(long long year, const transition_rule_t *rule)
{
    long long first_of_month = days_from_civil(year, rule->month, 1);
    int weekday_of_first = (int)((first_of_month % 7 + 7 + EPOCH_WEEKDAY) % 7);
    int day = 1 + (rule->weekday - weekday_of_first + 7) % 7 + (rule->week - 1) * 7;
    while (day > days_in_month(year, rule->month)) {
        day -= 7;
    }
    return (first_of_month + day - 1) * SECONDS_PER_DAY + rule->time_seconds;
}

static int days_in_month(long long year, int month)
{
    static const int lengths[] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
    bool leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    return month == 2 && leap ? 29 : lengths[month - 1];
}

static void fill_local_time(long long utc_seconds, struct tm *local_time)
{
    bool daylight = is_daylight_at(utc_seconds);
    long gmtoff = daylight ? s_zone.daylight_gmtoff : s_zone.standard_gmtoff;
    long long local_seconds = utc_seconds + gmtoff;
    long long days = floor_divide(local_seconds, SECONDS_PER_DAY);
    long long seconds_of_day = local_seconds - days * SECONDS_PER_DAY;
    long long year;
    int month, day;
    civil_from_days(days, &year, &month, &day);
    local_time->tm_year = (int)(year - 1900);
    local_time->tm_mon = month - 1;
    local_time->tm_mday = day;
    local_time->tm_hour = (int)(seconds_of_day / 3600);
    local_time->tm_min = (int)(seconds_of_day / 60 % 60);
    local_time->tm_sec = (int)(seconds_of_day % 60);
    local_time->tm_wday = (int)((days % 7 + 7 + EPOCH_WEEKDAY) % 7);
    local_time->tm_yday = (int)(days - days_from_civil(year, 1, 1));
    local_time->tm_isdst = daylight ? 1 : 0;
    local_time->tm_gmtoff = gmtoff;
    local_time->tm_zone = daylight ? s_zone.daylight_name : s_zone.standard_name;
}

/** @brief Days since 1970-01-01 of a proleptic Gregorian date (H. Hinnant's algorithm). */
static long long days_from_civil(long long year, int month, int day)
{
    year -= month <= 2;
    long long era = floor_divide(year, 400);
    long long year_of_era = year - era * 400;
    long long day_of_year = (153 * (month + (month > 2 ? -3 : 9)) + 2) / 5 + day - 1;
    long long day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    return era * 146097 + day_of_era - 719468;
}

static void civil_from_days(long long days, long long *year, int *month, int *day)
{
    days += 719468;
    long long era = floor_divide(days, 146097);
    long long day_of_era = days - era * 146097;
    long long year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36524 - day_of_era / 146096) / 365;
    long long day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    long long month_index = (5 * day_of_year + 2) / 153;
    *day = (int)(day_of_year - (153 * month_index + 2) / 5 + 1);
    *month = (int)(month_index < 10 ? month_index + 3 : month_index - 9);
    *year = year_of_era + era * 400 + (*month <= 2);
}

static long long floor_divide(long long dividend, long long divisor)
{
    long long quotient = dividend / divisor;
    return quotient - ((dividend % divisor != 0) && ((dividend < 0) != (divisor < 0)));
}
