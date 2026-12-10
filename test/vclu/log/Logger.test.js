// Logger (TODO.md 2.3): firmware levels, tags, byte-sized history ring, sinks.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Logger, LogLevel, formatLogEntry } from '../../../dist/vclu/log/Logger.js';

describe('Logger', () => {
  it('passes entries at or above the level to every sink, with tag and timestamp', () => {
    const firstSinkEntries = [];
    const secondSinkEntries = [];
    const logger = new Logger({
      level: LogLevel.info,
      sinks: [(entry) => firstSinkEntries.push(entry), (entry) => secondSinkEntries.push(entry)],
      wallMilliseconds: () => 1234,
    });
    const tftpLog = logger.tagged('tftp');
    tftpLog.error('broken');
    tftpLog.warning('odd');
    tftpLog.info('started');
    tftpLog.debug('dropped');
    assert.deepEqual(firstSinkEntries, [
      { level: LogLevel.error, tag: 'tftp', text: 'broken', timestampMilliseconds: 1234 },
      { level: LogLevel.warning, tag: 'tftp', text: 'odd', timestampMilliseconds: 1234 },
      { level: LogLevel.info, tag: 'tftp', text: 'started', timestampMilliseconds: 1234 },
    ]);
    assert.deepEqual(secondSinkEntries, firstSinkEntries);
  });

  it('follows a level change at run time (TelnetLogLevel)', () => {
    const entries = [];
    const logger = new Logger({ level: LogLevel.error, sinks: [(entry) => entries.push(entry)] });
    logger.log(LogLevel.info, 'lua', 'hidden');
    logger.level = LogLevel.debug;
    logger.log(LogLevel.debug, 'lua', 'shown');
    assert.deepEqual(entries.map((entry) => entry.text), ['shown']);
  });

  it('keeps a history bounded in bytes, dropping the oldest entries first', () => {
    const logger = new Logger({ sinks: [], historyBytes: 30 });
    logger.log(LogLevel.info, 'tag', 'first'); // "I tag: first\n" = 13 bytes
    logger.log(LogLevel.info, 'tag', 'second'); // 14 bytes, 27 in all
    assert.deepEqual(logger.history().map((entry) => entry.text), ['first', 'second']);
    logger.log(LogLevel.info, 'tag', 'third'); // 40 > 30: "first" goes
    assert.deepEqual(logger.history().map((entry) => entry.text), ['second', 'third']);
  });

  it('removes a sink; a throwing sink does not stop the others', () => {
    const entries = [];
    const logger = new Logger({ sinks: [() => { throw new Error('closed socket'); }] });
    const removeSink = logger.addSink((entry) => entries.push(entry));
    logger.log(LogLevel.error, 'mqtt', 'one');
    removeSink();
    logger.log(LogLevel.error, 'mqtt', 'two');
    assert.deepEqual(entries.map((entry) => entry.text), ['one']);
  });

  it('formats entries ESP_LOG style', () => {
    assert.equal(formatLogEntry({ level: LogLevel.warning, tag: 'lua', text: 'x', timestampMilliseconds: 0 }), 'W lua: x');
  });
});
