/**
 * @file clu_os_time.h
 * @brief Force-included into loslib.c only (build.sh: -include): os.time / os.date read the
 *        virtual clock and the CLU time zone (feature 23) instead of the host clock and zone.
 *
 * Emscripten's localtime() follows the Node process zone, not the TZ the firmware sets with
 * setenv("TZ") + tzset() (main/clu_time.c apply_zone); clu_tz.c evaluates that POSIX rule itself.
 */
#ifndef CLU_OS_TIME_H
#define CLU_OS_TIME_H

#include <time.h>

time_t clu_time(time_t *result);
time_t clu_mktime(struct tm *local_time);
struct tm *clu_localtime(const time_t *seconds);

#define time(result)        clu_time(result)
#define mktime(local_time)  clu_mktime(local_time)
#define localtime(seconds)  clu_localtime(seconds)

#endif
