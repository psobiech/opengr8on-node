/**
 * @file clu_tz.h
 * @brief CLU time zone (clu_tz.c): set the POSIX TZ rule used by os.date / os.time.
 */
#ifndef CLU_TZ_H
#define CLU_TZ_H

/** @brief Apply a POSIX TZ rule (firmware main/clu_time.c TZ[] form). @return 0, or -1 if unsupported. */
int clu_tz_set_zone(const char *posix_rule);

#endif
