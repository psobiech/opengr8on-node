/**
 * CLU TimeZone (local CLU feature 23) → POSIX TZ rule: the firmware's TZ[] table in
 * main/clu_time.c, index for index. The Lua VM evaluates the rule (native/lua-wasm/clu_tz.c), so
 * os.date and the local CLU's date / time features follow the CLU zone, not the host's.
 */
export const TIME_ZONE_RULES: readonly string[] = Object.freeze([
  'CET-1CEST,M3.5.0,M10.5.0/3', //    0  Europe/Warsaw
  'GMT0BST,M3.5.0/1,M10.5.0', //      1  Europe/London
  'MSK-3', //                         2  Europe/Moscow
  '<+03>-3', //                       3  Europe/Istanbul
  'EET-2EEST,M3.5.0/3,M10.5.0/4', //  4  Europe/Athens
  '<+04>-4', //                       5  Asia/Dubai
  'WIB-7', //                         6  Asia/Jakarta
  'HKT-8', //                         7  Asia/HongKong
  'AEST-10AEDT,M10.1.0,M4.1.0/3', //  8  Australia/Sydney
  'AWST-8', //                        9  Australia/Perth
  'AEST-10', //                       10 Australia/Brisbane
  'NZST-12NZDT,M9.5.0,M4.1.0/3', //   11 NewZealand/Auckland
  'HST10', //                         12 USA/Hawaii
  'AKST9AKDT,M3.2.0,M11.1.0', //      13 USA/Alaska
  'CST6CDT,M3.2.0,M11.1.0', //        14 USA/CentralTime
  'EST5EDT,M3.2.0,M11.1.0', //        15 USA/EasternTime
  'AST4', //                          16 USA/AtlanticTime
  '<-03>3', //                        17 America/Brazil
  '<-05>5', //                        18 America/Colombia
  '<-03>3', //                        19 America/Argentina
  'CST6', //                          20 America/CentralAmerica
  'PST8PDT,M3.2.0,M11.1.0', //        21 Pacific Time
  'UTC0', //                          22 UTC
  'IST-5:30', //                      23 Asia/Kolkata
  '<+0330>-3:30', //                  24 Asia/Tehran
  '<+03>-3', //                       25 Asia/Riyadh
  'WAT-1', //                         26 Africa/Lagos
  'SAST-2', //                        27 Africa/Johannesburg
]);

/** Firmware apply_zone: an index out of range (NaN, negative, too big) means 0, Europe/Warsaw. */
export function normalizeTimeZoneIndex(index: number): number {
  return Number.isInteger(index) && index >= 0 && index < TIME_ZONE_RULES.length ? index : 0;
}
