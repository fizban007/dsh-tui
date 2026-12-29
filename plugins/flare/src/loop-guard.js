/** Port of flare-code's streaming repetition/reasoning loop detector and worker progress guard. */

export const MIN_REPEAT_SUBSTRING_CHARS = 40;
export const MIN_CONSECUTIVE_SUBSTRING_REPEATS = 4;
export const MIN_SHORT_REPEAT_SUBSTRING_CHARS = 12;
export const MIN_SHORT_CONSECUTIVE_SUBSTRING_REPEATS = 8;
const MIN_NGRAM_WORDS = 16;
const MIN_NGRAM_REPEATS = 5;
const MIN_PERIOD_DISTINCT_ALNUM = 4;
const FILE_MIN_CONSECUTIVE_SUBSTRING_REPEATS = 16;
const FILE_MIN_SHORT_CONSECUTIVE_SUBSTRING_REPEATS = 48;
const FILE_MIN_REPEAT_RUN_CHARS = 2048;
const LOW_DIVERSITY_RUNAWAY_CHARS = 2048;
const FILE_LOW_DIVERSITY_RUNAWAY_CHARS = 3072;
const SUBSTRING_WINDOW_CHARS = 4096;
const FILE_SUBSTRING_WINDOW_CHARS = 8192;
const NGRAM_WINDOW_WORDS = 400;
const NGRAM_SPAN_MAX_NOVELTY_RATIO = 0.28;
const LOW_NOVELTY_MIN_CHARS = 12 * 1024;
const LOW_NOVELTY_WINDOW_WORDS = 300;
const LOW_NOVELTY_MAX_RATIO = 0.15;
const SUBSTRING_SCAN_STRIDE_BYTES = 16;
const FILE_SUBSTRING_SCAN_STRIDE_BYTES = 64;
const WORD_SCAN_STRIDE = 4;

function isWhitespaceChar(ch) {
  return /\s/u.test(ch);
}

function trimWord(token) {
  const trimmed = token.replace(/^[^\p{L}\p{N}_]+|[^\p{L}\p{N}_]+$/gu, '');
  return trimmed.length === 0 ? token.toLowerCase() : trimmed.toLowerCase();
}

class StreamTracker {
  constructor() {
    this.buf = '';
    this.words = [];
    /** Start offset of an in-progress whitespace-delimited word, if any. */
    this.activeWordStart = undefined;
    this.lastSubstringScanLen = 0;
    this.completedWords = 0;
    this.lastWordScanAt = 0;
  }

  clear() {
    this.buf = '';
    this.words = [];
    this.activeWordStart = undefined;
    this.lastSubstringScanLen = 0;
    this.completedWords = 0;
    this.lastWordScanAt = 0;
  }

  push(delta) {
    const base = this.buf.length;
    this.buf += delta;
    let i = base;
    const len = this.buf.length;
    while (i < len) {
      if (isWhitespaceChar(this.buf[i])) {
        if (this.activeWordStart !== undefined) {
          // Complete a logical word once, even when it spanned many deltas: an unbroken
          // long token (base64, minified data, a divider) is never rescanned per delta.
          const token = this.buf.slice(this.activeWordStart, i);
          const norm = trimWord(token);
          if (this.words.length >= NGRAM_WINDOW_WORDS) this.words.shift();
          this.words.push({ startIdx: this.activeWordStart, norm });
          this.completedWords += 1;
          this.activeWordStart = undefined;
        }
        i += 1;
        continue;
      }
      if (this.activeWordStart === undefined) this.activeWordStart = i;
      i += 1;
    }
    const minShortTotal = MIN_SHORT_REPEAT_SUBSTRING_CHARS * MIN_SHORT_CONSECUTIVE_SUBSTRING_REPEATS;
    const runSubstringScan = this.buf.length >= minShortTotal
      && (this.lastSubstringScanLen === 0
        || this.buf.length - this.lastSubstringScanLen >= SUBSTRING_SCAN_STRIDE_BYTES);
    if (runSubstringScan) this.lastSubstringScanLen = this.buf.length;
    const minNgramWords = MIN_NGRAM_WORDS * MIN_NGRAM_REPEATS;
    const eligibleForWords = this.words.length >= minNgramWords
      || (this.buf.length >= LOW_NOVELTY_MIN_CHARS && this.words.length >= LOW_NOVELTY_WINDOW_WORDS);
    const runWordScans = eligibleForWords
      && (this.lastWordScanAt === 0
        || this.completedWords - this.lastWordScanAt >= WORD_SCAN_STRIDE);
    if (runWordScans) this.lastWordScanAt = Math.max(1, this.completedWords);
    return { runSubstringScan, runWordScans };
  }
}

class ToolArgTracker {
  constructor() {
    this.buf = '';
    this.lastScanLen = 0;
  }
}

function tailChars(text, maxChars) {
  if (text.length <= maxChars) return Array.from(text);
  // At most two UTF-16 code units per code point: slicing the last 2*maxChars code units
  // is enough to recover the last `maxChars` code points without converting the whole
  // accumulated buffer on every streaming scan.
  const chars = Array.from(text.slice(Math.max(0, text.length - maxChars * 2)));
  return chars.length <= maxChars ? chars : chars.slice(chars.length - maxChars);
}

function computeZReversed(chars) {
  const n = chars.length;
  const z = new Array(n).fill(0);
  if (n === 0) return z;
  z[0] = n;
  let l = 0;
  let r = 0;
  for (let i = 1; i < n; i += 1) {
    if (i < r) z[i] = Math.min(r - i, z[i - l]);
    while (i + z[i] < n && chars[n - 1 - z[i]] === chars[n - 1 - (i + z[i])]) z[i] += 1;
    if (i + z[i] > r) {
      l = i;
      r = i + z[i];
    }
  }
  return z;
}

function hasMinDistinctAlnum(slice, minDistinct) {
  if (minDistinct === 0) return true;
  const target = Math.min(minDistinct, MIN_PERIOD_DISTINCT_ALNUM);
  const seen = new Set();
  for (const ch of slice) {
    if (!/[\p{L}\p{N}]/u.test(ch)) continue;
    seen.add(ch.toLowerCase());
    if (seen.size >= target) return true;
  }
  return false;
}

function scanConsecutivePeriodRangeZ(chars, z, minPeriod, maxPeriod, minRepeats, minRunChars, minDistinctAlnum) {
  const n = chars.length;
  if (minPeriod > maxPeriod) return undefined;
  // Distinct alphanumeric counts for every suffix length up to maxPeriod, computed once
  // per scan: the diversity check is a per-period window ending at the end of `chars`, so
  // rescanning each period's slice made low-diversity runs quadratic inside every scan.
  const targetDistinct = Math.min(minDistinctAlnum, MIN_PERIOD_DISTINCT_ALNUM);
  let suffixDistinct;
  if (targetDistinct > 0) {
    suffixDistinct = new Uint8Array(maxPeriod + 1);
    const seen = new Set();
    for (let length = 1; length <= maxPeriod; length += 1) {
      const ch = chars[n - length];
      if (ch !== undefined && /[\p{L}\p{N}]/u.test(ch)) seen.add(ch.toLowerCase());
      suffixDistinct[length] = seen.size;
    }
  }
  for (let period = minPeriod; period <= maxPeriod; period += 1) {
    const reqRepeats = minRunChars > 0 ? Math.max(minRepeats, Math.ceil(minRunChars / period)) : minRepeats;
    const minRunLen = period * reqRepeats;
    if (minRunLen > n) continue;
    const checkSpan = period * (reqRepeats - 1);
    if (z[period] < checkSpan) continue;
    if (targetDistinct > 0 && (suffixDistinct?.[period] ?? 0) < targetDistinct) continue;
    const fullRunLen = period + z[period];
    let runStartIdx = n - fullRunLen;
    while (n - runStartIdx > minRunLen && /[.!?,;:\n\r \t]/.test(chars[runStartIdx] ?? '')) {
      runStartIdx += 1;
    }
    const runLen = n - runStartIdx;
    const repeats = Math.floor(runLen / period);
    return [period, repeats, runStartIdx];
  }
  return undefined;
}

function detectLowDiversityRunaway(chars, z, minRunChars) {
  const n = chars.length;
  if (n < minRunChars) return undefined;
  const maxPeriod = Math.min(128, Math.floor(n / 8));
  for (let period = 1; period <= maxPeriod; period += 1) {
    const minRepeats = Math.max(8, Math.ceil(minRunChars / period));
    if (period * minRepeats > n) continue;
    const hit = scanConsecutivePeriodRangeZ(chars, z, period, period, minRepeats, minRunChars, 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function detectConsecutiveSubstringRepeat(buf, windowChars, fileContent = false) {
  const minTotal = fileContent
    ? Math.min(FILE_MIN_REPEAT_RUN_CHARS, MIN_SHORT_REPEAT_SUBSTRING_CHARS * FILE_MIN_SHORT_CONSECUTIVE_SUBSTRING_REPEATS)
    : MIN_SHORT_REPEAT_SUBSTRING_CHARS * MIN_SHORT_CONSECUTIVE_SUBSTRING_REPEATS;
  if (buf.length < minTotal) return undefined;
  const chars = tailChars(buf, windowChars);
  const n = chars.length;
  if (n < minTotal) return undefined;
  const z = computeZReversed(chars);
  const longMinRepeats = fileContent ? FILE_MIN_CONSECUTIVE_SUBSTRING_REPEATS : MIN_CONSECUTIVE_SUBSTRING_REPEATS;
  const longRunChars = fileContent ? FILE_MIN_REPEAT_RUN_CHARS : 0;
  let hit = scanConsecutivePeriodRangeZ(
    chars, z, MIN_REPEAT_SUBSTRING_CHARS, Math.floor(n / longMinRepeats),
    longMinRepeats, longRunChars, MIN_PERIOD_DISTINCT_ALNUM,
  );
  if (hit !== undefined) return hit;
  const shortRepeats = fileContent ? FILE_MIN_SHORT_CONSECUTIVE_SUBSTRING_REPEATS : MIN_SHORT_CONSECUTIVE_SUBSTRING_REPEATS;
  const shortMax = Math.min(MIN_REPEAT_SUBSTRING_CHARS - 1, Math.floor(n / shortRepeats));
  hit = scanConsecutivePeriodRangeZ(
    chars, z, MIN_SHORT_REPEAT_SUBSTRING_CHARS, shortMax,
    shortRepeats, longRunChars, MIN_PERIOD_DISTINCT_ALNUM,
  );
  if (hit !== undefined) return hit;
  return detectLowDiversityRunaway(chars, z, fileContent ? FILE_LOW_DIVERSITY_RUNAWAY_CHARS : LOW_DIVERSITY_RUNAWAY_CHARS);
}

function detectNgramCycle(words) {
  if (words.length < MIN_NGRAM_WORDS * MIN_NGRAM_REPEATS) return undefined;
  const groups = new Map();
  for (let start = 0; start <= words.length - MIN_NGRAM_WORDS; start += 1) {
    const key = words.slice(start, start + MIN_NGRAM_WORDS).map(word => word.norm).join('\u0000');
    let group = groups.get(key);
    if (group === undefined) {
      group = { lastStart: start, count: 1, firstStart: start };
      groups.set(key, group);
      continue;
    }
    if (start < group.lastStart + MIN_NGRAM_WORDS) continue;
    group.count += 1;
    group.lastStart = start;
    if (group.count >= MIN_NGRAM_REPEATS) {
      // Reject low-diversity fills (`0 0 0 ...`, spaced dashes, Markdown table dividers) even
      // when 16-token windows repeat: the repeated window itself must contain at least
      // MIN_PERIOD_DISTINCT_ALNUM distinct alphanumeric characters.
      const ngramChars = words.slice(start, start + MIN_NGRAM_WORDS).map(word => word.norm).join('');
      if (!hasMinDistinctAlnum(ngramChars, MIN_PERIOD_DISTINCT_ALNUM)) continue;
      const spanEnd = start + MIN_NGRAM_WORDS;
      const span = words.slice(group.firstStart, spanEnd);
      const unique = new Set(span.map(word => word.norm)).size;
      const novelty = unique / span.length;
      if (novelty < NGRAM_SPAN_MAX_NOVELTY_RATIO) {
        return { occurrences: MIN_NGRAM_REPEATS, prefixIdx: words[group.firstStart].startIdx };
      }
    }
  }
  return undefined;
}

function isLineBreakChar(ch) {
  return ch === '\n' || ch === '\r' || ch === '\u0085' || ch === '\u2028' || ch === '\u2029';
}

function lineBreakCount(gap) {
  let count = 0;
  for (let index = 0; index < gap.length; index += 1) {
    const ch = gap[index];
    if (ch === '\r') {
      if (gap[index + 1] === '\n') index += 1;
      count += 1;
    } else if (isLineBreakChar(ch)) {
      count += 1;
    }
  }
  return count;
}

function tokenIsAtLineStart(buf, tokenStart) {
  const before = buf.slice(0, tokenStart).replace(/[^\S\n\r\u0085\u2028\u2029]+$/u, '');
  if (before.length === 0) return true;
  return isLineBreakChar(before[before.length - 1] ?? '');
}

function firstAlphaIsLowercase(text) {
  for (const ch of text) {
    if (/\p{L}/u.test(ch)) return /\p{Ll}/u.test(ch);
  }
  return false;
}

const DOTTED_ABBREVIATIONS = new Set([
  'e.g.', 'i.e.', 'etc.', 'vs.', 'fig.', 'dr.', 'mr.', 'mrs.', 'ms.', 'prof.', 'st.', 'no.',
  'approx.', 'cf.', 'inc.',
]);

function isDottedAbbreviation(token, atLineStart) {
  const core = token.replace(/^[([{"'`*_\u201c\u2018\u00ab]+/u, '');
  if (DOTTED_ABBREVIATIONS.has(core.toLowerCase())) return true;
  if (!core.endsWith('.')) return false;
  const stem = core.slice(0, -1);
  if (stem.length === 0) return true;
  if (atLineStart && /^[0-9]+$/u.test(stem)) return true;
  return stem.includes('.') && stem.split('.').every(part => [...part].length === 1 && /^\p{L}$/u.test(part));
}

function endsSentence(raw, atLineStart) {
  const core = raw.replace(/[)\]}"'`*_\u201d\u2019\u00bb]+$/u, '');
  const last = [...core].at(-1);
  if (last === undefined) return false;
  if (last === '!' || last === '?' || last === '\u3002' || last === '\uff01' || last === '\uff1f') return true;
  if (last !== '.') return false;
  return !core.endsWith('..') && !isDottedAbbreviation(core, atLineStart);
}

function hasWrappedSentenceEnd(tail) {
  let atLineStart = false;
  let seenLineBreak = false;
  let prevEnd = 0;
  let taken = 0;
  for (const match of tail.matchAll(/\S+/gu)) {
    if (taken >= 64) break;
    taken += 1;
    const token = match[0];
    const tokenStart = match.index ?? 0;
    const gap = tail.slice(prevEnd, tokenStart);
    const breaks = lineBreakCount(gap);
    if (breaks >= 2) return false;
    if (breaks === 1) {
      atLineStart = true;
      seenLineBreak = true;
    }
    const tokenAtLineStart = atLineStart;
    if (atLineStart) {
      if (!firstAlphaIsLowercase(token)) return false;
      atLineStart = false;
    }
    if (endsSentence(token, tokenAtLineStart)) return seenLineBreak;
    prevEnd = tokenStart + token.length;
  }
  return false;
}

/**
 * Excludes contiguous repeated loop vocabulary before the low-novelty detection window while
 * preserving completed clean sentences and lines (flare-code `extend_low_novelty_start`).
 */
function extendLowNoveltyStart(buf, start, words) {
  const counts = new Map();
  for (const word of words.slice(words.length - LOW_NOVELTY_WINDOW_WORDS)) {
    counts.set(word.norm, (counts.get(word.norm) ?? 0) + 1);
  }
  const prefixTokens = [];
  for (const match of buf.slice(0, start).matchAll(/\S+/gu)) {
    const text = match[0];
    const tokenStart = match.index ?? 0;
    prefixTokens.push({ text, start: tokenStart, end: tokenStart + text.length });
  }
  const firstTail = /\S+/u.exec(buf.slice(start));
  let nextTokenStart = start;
  let nextTokenStartsLowercase = firstTail === null ? false : firstAlphaIsLowercase(firstTail[0]);
  let boundary = undefined;
  let boundaryFromSentence = false;
  let foundClean = false;
  for (let index = prefixTokens.length - 1; index >= 0; index -= 1) {
    const token = prefixTokens[index];
    const tokenStart = token.start;
    const tokenEnd = token.end;
    const gapAfter = buf.slice(tokenEnd, nextTokenStart);
    const atLineStart = tokenIsAtLineStart(buf, tokenStart);
    const sentenceEnd = endsSentence(token.text, atLineStart);
    const breaks = lineBreakCount(gapAfter);
    const lineBreak = breaks > 0;
    const paragraphBreak = breaks >= 2;
    const wrappedSentenceBreak = lineBreak
      && !paragraphBreak
      && !sentenceEnd
      && nextTokenStartsLowercase
      && (boundaryFromSentence || (boundary === undefined && hasWrappedSentenceEnd(buf.slice(tokenEnd))));
    const isBoundary = sentenceEnd || paragraphBreak || (lineBreak && !wrappedSentenceBreak);
    if (!foundClean) {
      if (isBoundary) {
        boundary = tokenEnd;
        boundaryFromSentence = sentenceEnd;
      }
      const isLoopWord = (counts.get(trimWord(token.text)) ?? 0) >= 2;
      if (!isLoopWord) {
        if (boundary !== undefined) return boundary;
        // The clean word sits inside an incomplete sentence/line straddling `start`:
        // return the preceding completed boundary instead of a fragment.
        foundClean = true;
      }
    } else if (sentenceEnd || paragraphBreak || (lineBreak && !nextTokenStartsLowercase)) {
      return tokenEnd;
    }
    nextTokenStartsLowercase = firstAlphaIsLowercase(token.text);
    nextTokenStart = tokenStart;
  }
  return 0;
}

function detectLowNoveltyReasoning(buf, words, totalChars) {
  if (totalChars < LOW_NOVELTY_MIN_CHARS || words.length < LOW_NOVELTY_WINDOW_WORDS) return undefined;
  const startIdx = words.length - LOW_NOVELTY_WINDOW_WORDS;
  const slice = words.slice(startIdx);
  const unique = new Set(slice.map(word => word.norm)).size;
  if (unique / LOW_NOVELTY_WINDOW_WORDS < LOW_NOVELTY_MAX_RATIO) {
    return extendLowNoveltyStart(buf, words[startIdx].startIdx, words);
  }
  return undefined;
}

function detectLoop(tracker, inReasoning, runSubstringScan, runWordScans) {
  const buf = tracker.buf;
  if (runSubstringScan) {
    const hit = detectConsecutiveSubstringRepeat(buf, SUBSTRING_WINDOW_CHARS, false);
    if (hit !== undefined) {
      const [period, repeats, prefixIdx] = hit;
      return {
        inReasoning,
        reason: `consecutive ${period}-char substring repeated ${repeats} times in ${inReasoning ? 'reasoning' : 'text'}`,
        preLoopPrefix: buf.slice(0, prefixIdx).trimEnd(),
      };
    }
  }
  if (runWordScans) {
    const cycle = detectNgramCycle(tracker.words);
    if (cycle !== undefined) {
      return {
        inReasoning,
        reason: `${MIN_NGRAM_WORDS}-word n-gram cycle repeated ${cycle.occurrences} times in ${inReasoning ? 'reasoning' : 'text'}`,
        preLoopPrefix: buf.slice(0, cycle.prefixIdx).trimEnd(),
      };
    }
    if (inReasoning) {
      const prefixIdx = detectLowNoveltyReasoning(buf, tracker.words, buf.length);
      if (prefixIdx !== undefined) {
        return {
          inReasoning: true,
          reason: 'excessive low-novelty reasoning loop without progress',
          preLoopPrefix: buf.slice(0, prefixIdx).trimEnd(),
        };
      }
    }
  }
  return undefined;
}

export class LoopGuard {
  constructor() {
    this.reasoningTracker = new StreamTracker();
    this.textTracker = new StreamTracker();
    this.toolArgsBufs = new Map();
  }

  reset() {
    this.reasoningTracker.clear();
    this.textTracker.clear();
    this.toolArgsBufs.clear();
  }

  reasoning() {
    return this.reasoningTracker.buf;
  }

  text() {
    return this.textTracker.buf;
  }

  pushReasoning(delta) {
    if (!delta) return undefined;
    const { runSubstringScan, runWordScans } = this.reasoningTracker.push(delta);
    const detection = detectLoop(this.reasoningTracker, true, runSubstringScan, runWordScans);
    if (detection !== undefined) {
      // A reasoning loop keeps only the clean prefix before the repeated run, matching
      // upstream flare-code (`detection.pre_loop_prefix`).
      detection.cleanReasoning = detection.preLoopPrefix;
    }
    return detection;
  }

  pushText(delta) {
    if (!delta) return undefined;
    const { runSubstringScan, runWordScans } = this.textTracker.push(delta);
    const detection = detectLoop(this.textTracker, false, runSubstringScan, runWordScans);
    if (detection !== undefined) {
      // A text loop reraised as `continue_final_message` carries all reasoning emitted
      // before the loop, not just a reasoning-local prefix (upstream lib.rs).
      detection.cleanReasoning = this.reasoning();
    }
    return detection;
  }

  pushToolArgs(callIndex, toolName, delta) {
    if (!delta) return undefined;
    let tracker = this.toolArgsBufs.get(callIndex);
    if (tracker === undefined) {
      tracker = new ToolArgTracker();
      this.toolArgsBufs.set(callIndex, tracker);
    }
    tracker.buf += delta;
    const isFileContent = toolName === 'write' || toolName === 'edit';
    const minTotal = isFileContent
      ? Math.min(FILE_MIN_REPEAT_RUN_CHARS, MIN_SHORT_REPEAT_SUBSTRING_CHARS * FILE_MIN_SHORT_CONSECUTIVE_SUBSTRING_REPEATS)
      : MIN_SHORT_REPEAT_SUBSTRING_CHARS * MIN_SHORT_CONSECUTIVE_SUBSTRING_REPEATS;
    if (tracker.buf.length < minTotal) return undefined;
    const stride = isFileContent ? FILE_SUBSTRING_SCAN_STRIDE_BYTES : SUBSTRING_SCAN_STRIDE_BYTES;
    if (tracker.lastScanLen !== 0 && tracker.buf.length - tracker.lastScanLen < stride) return undefined;
    tracker.lastScanLen = tracker.buf.length;
    const hit = detectConsecutiveSubstringRepeat(
      tracker.buf,
      isFileContent ? FILE_SUBSTRING_WINDOW_CHARS : SUBSTRING_WINDOW_CHARS,
      isFileContent,
    );
    if (hit === undefined) return undefined;
    const [period, repeats, prefixIdx] = hit;
    // Name the tool whose arguments looped (`finish`, `shell`, `edit`, `write`, …): the
    // same substring shape means different things for a summary JSON and a file write.
    const toolLabel = typeof toolName === 'string' && toolName.length > 0 ? `${toolName} ` : '';
    return {
      inReasoning: false,
      reason: `consecutive ${period}-char substring repeated ${repeats} times in ${toolLabel}tool arguments`,
      preLoopPrefix: tracker.buf.slice(0, prefixIdx).trimEnd(),
      cleanReasoning: this.reasoning(),
    };
  }
}

/** Worker progress guard ported from flare-code's WorkerProgressGuard. */
export class WorkerProgressGuard {
  constructor() {
    this.lastCallSignature = undefined;
    this.consecutiveIdenticalCalls = 0;
    this.recentCallSigs = [];
    this.readSpans = new Map();
    this.fullFileReads = new Set();
    this.microReadsPerFile = new Map();
    this.redundantReadStrikes = 0;
    this.readonlyWriteAttempts = 0;
    this.consecutiveNoopShells = 0;
  }

  onWorkspaceMutation() {
    this.recentCallSigs = [];
    this.readSpans.clear();
    this.fullFileReads.clear();
    this.microReadsPerFile.clear();
    this.redundantReadStrikes = 0;
  }

  checkRoundSignature(signature) {
    const encoded = JSON.stringify(signature);
    if (this.lastCallSignature === encoded) this.consecutiveIdenticalCalls += 1;
    else {
      this.lastCallSignature = encoded;
      this.consecutiveIdenticalCalls = 0;
    }
    const priorInWindow = this.recentCallSigs.filter(previous => previous === encoded).length;
    this.recentCallSigs.push(encoded);
    while (this.recentCallSigs.length > 12) this.recentCallSigs.shift();
    if (this.consecutiveIdenticalCalls >= 3) {
      return { verdict: 'terminate', reason: 'worker repeated identical tool calls across 4 consecutive rounds without progress' };
    }
    if (priorInWindow >= 3) {
      return { verdict: 'terminate', reason: 'worker cycled between identical tool calls across recent rounds without progress' };
    }
    if (this.consecutiveIdenticalCalls === 2 || priorInWindow === 2) {
      return {
        verdict: 'nudge',
        message: 'Repeated identical tool call detected. Do NOT repeat the same call or cycle between the same arguments; take a different action or call `finish(success, summary, pins)` now.',
      };
    }
    return { verdict: 'allow' };
  }

  checkReadBeforeExec(args, alreadyStruckThisRound) {
    const rawPath = typeof args?.path === 'string' ? args.path : '';
    const path = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (path.length === 0) return { verdict: 'allow' };
    const start = Number.isSafeInteger(args.start_line) && args.start_line >= 1 ? args.start_line : undefined;
    const end = Number.isSafeInteger(args.end_line) && args.end_line >= 1 ? args.end_line : undefined;
    const covered = this.fullFileReads.has(path)
      || (start !== undefined && end !== undefined && this.readSpans.get(path)?.some(([a, b]) => a <= start && Math.max(start, end) <= b));
    if (covered) {
      if (!alreadyStruckThisRound) {
        this.redundantReadStrikes += 1;
        if (this.redundantReadStrikes >= 4) {
          return { verdict: 'terminate', reason: 'worker repeatedly re-read unchanged file ranges without progress' };
        }
      }
      return {
        verdict: 'nudge',
        message: `Redundant read: \`${path}\` lines ${start ?? 1}-${end ?? 'EOF'} were already read earlier in this fork and the file has not changed. Use the numbered lines already in context or call \`finish(success, summary, pins)\` now.`,
      };
    }
    if (start !== undefined && end !== undefined && end >= start && (end - start + 1) <= 12 && this.readSpans.has(path)) {
      const count = (this.microReadsPerFile.get(path) ?? 0) + 1;
      this.microReadsPerFile.set(path, count);
      if (count >= 6) {
        if (!alreadyStruckThisRound) {
          this.redundantReadStrikes += 1;
          if (this.redundantReadStrikes >= 4) {
            return { verdict: 'terminate', reason: 'worker issued excessive tiny reads on an unchanged file without progress' };
          }
        }
        return {
          verdict: 'nudge',
          message: `Too many tiny line-by-line reads on unchanged \`${path}\`. Read a larger section in one call (up to 2,000 lines) or call \`finish(success, summary, pins)\` now.`,
        };
      }
    }
    return { verdict: 'allow' };
  }

  resetRedundantReadStrikes() {
    this.redundantReadStrikes = 0;
  }

  recordReadSuccess(args, summary, content) {
    const rawPath = typeof args?.path === 'string' ? args.path : '';
    const path = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (path.length === 0) return;
    if (!content.startsWith('[')) this.fullFileReads.add(path);
    const match = /:(\d+)-(\d+)\s+\(\d+ lines\)/.exec(String(summary ?? ''));
    if (match !== null) {
      const start = Number(match[1]);
      const end = Number(match[2]);
      const spans = this.readSpans.get(path) ?? [];
      spans.push([start, end]);
      spans.sort((a, b) => a[0] - b[0]);
      const merged = [];
      for (const span of spans) {
        const last = merged[merged.length - 1];
        if (last !== undefined && span[0] <= last[1] + 1) last[1] = Math.max(last[1], span[1]);
        else merged.push([...span]);
      }
      this.readSpans.set(path, merged);
    }
  }

  resetNoopShells() {
    this.consecutiveNoopShells = 0;
  }

  checkScoutShellBeforeExec(args) {
    if (!isNoopShellCommand(args)) {
      this.consecutiveNoopShells = 0;
      return { verdict: 'allow' };
    }
    this.consecutiveNoopShells += 1;
    const effectiveStrikes = this.consecutiveNoopShells + (this.readonlyWriteAttempts > 0 ? 1 : 0);
    if (effectiveStrikes >= 3) {
      return {
        verdict: 'terminate',
        reason: 'read-only scout transaction issued consecutive no-op shell commands without progress; call finish(success, summary, pins) to return to the main thread',
      };
    }
    if (effectiveStrikes >= 2) {
      return {
        verdict: 'nudge',
        message: 'No-op shell command blocked inside read-only scout. Callable tools here are ONLY `read`, `grep`, `shell`, and `finish` (`edit`, `write`, and `modify` are NOT callable until you call `finish`). Call `finish(success, summary, pins)` now to return to the main thread.',
      };
    }
    return { verdict: 'allow' };
  }

  onScoutReadonlyWriteError() {
    this.readonlyWriteAttempts += 1;
    if (this.readonlyWriteAttempts >= 2) {
      return {
        verdict: 'terminate',
        reason: 'read-only scout transaction repeatedly attempted to modify the source tree; call modify on the main thread for edits',
      };
    }
    return {
      verdict: 'nudge',
      message: '\n\n[SCOUT — READ-ONLY WRITE BLOCKED] The source tree is mounted read-only, and `edit`, `write`, and `modify` are NOT callable inside `scout`. Call `finish(success: true, summary, pins)` NOW to return to the main thread, where `modify` is callable.',
    };
  }
}

function isNoopShellCommand(args) {
  const command = typeof args?.command === 'string' ? args.command.trim() : '';
  if (command.length === 0 || command === 'true' || command === ':') return true;
  if (/[\n|><;&`]/.test(command) || command.includes('$(')) return false;
  const first = command.split(/\s+/)[0] ?? '';
  return ['echo', 'printf', 'true', ':'].includes(first);
}
