/**
 * Turn one normalized conversation into a durable DSH session.
 *
 * The session is written through the public persistence seam
 * (`ctx.sessionPersistence.create/append/flush/close`), so the backend owns
 * directory escaping, Zstandard framing, locking and crash recovery.
 *
 * Two event shapes are supported:
 *
 *  - `mode: 'full'` (default) — faithful transcript: assistant text/reasoning/
 *    tool-call content blocks plus `tool/call` + `tool/result` events. Best for
 *    reading; resuming may hit model-provider rules about historical thinking
 *    blocks and tool-call ids.
 *  - `mode: 'compatible'` — resume-safe transcript: every model round becomes a
 *    plain assistant text message (tool calls/results inlined as text, reasoning
 *    omitted) and no tool wire events are written. Any provider accepts this
 *    history, and it is much cheaper in context.
 *
 * Both modes start the surface with an empty, protected `system/message` head:
 * DSH v4 requires one so the agent loop can append its system prompt on resume,
 * and the projection of empty content contributes no wire message.
 */
import { randomUUID } from 'node:crypto';

/** Maximum characters kept in a transcript title. */
const TITLE_MAX_CHARS = 160;

/** Maximum characters of one tool-call argument summary in compatible mode. */
const COMPATIBLE_ARGS_MAX = 4_000;

/**
 * Event types that occupy a node on the v4 model-visible surface.
 *
 * A compaction may only shadow a contiguous slice of this surface, so the writer
 * has to build the span from exactly these types rather than from messages alone.
 */
const SURFACE_EVENT_TYPES = new Set([
  'system/message',
  'user/message',
  'developer/message',
  'assistant/message',
  'tool/result',
]);

/** Provider/model pair recorded on imported assistant messages (neutral, so
 * the LLM adapter never mistakes imported history for another model's replay). */
function modelSource(conversation) {
  const provider = typeof conversation.source === 'string' && conversation.source !== '' ? conversation.source : 'imported';
  return { kind: 'model', provider, model: 'imported' };
}

/** Clamp a millisecond timestamp to a non-negative safe integer. */
function safeTime(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value);
  if (typeof fallback === 'number' && Number.isFinite(fallback) && fallback >= 0) return Math.trunc(fallback);
  return Date.now();
}

/** One-line transcript title. */
function cleanTitle(title, fallback) {
  const text = typeof title === 'string' ? title.replaceAll(/\s+/g, ' ').trim() : '';
  if (text === '') return fallback;
  return text.length <= TITLE_MAX_CHARS ? text : `${text.slice(0, TITLE_MAX_CHARS)}…`;
}

/**
 * Make a tool-call id acceptable to every model provider: the Anthropic-style
 * wire format (and DeepSeek's compatible endpoint) accept only
 * `[A-Za-z0-9_-]`. Imported ids frequently contain newlines, spaces, `/` or
 * `:` (measured 64% on one large Cursor conversation), which would make a
 * resumed request invalid.
 * @param raw - source call id.
 * @param used - per-conversation map of already produced ids.
 * @returns sanitized, conversation-unique id.
 */
function sanitizeCallId(raw, used) {
  let base = typeof raw === 'string' ? raw : '';
  base = base.replaceAll(/[^A-Za-z0-9_-]/g, '_').replaceAll(/_+/g, '_');
  if (base === '') base = 'call';
  if (base.length > 96) base = base.slice(0, 96);
  const count = used.get(base) ?? 0;
  used.set(base, count + 1);
  return count === 0 ? base : `${base}_${count + 1}`;
}

/**
 * Normalize historical tool arguments to a JSON object string.
 *
 * Some agents store arguments as a JSON-encoded string inside the arguments
 * string (double encoding, measured on 19–52% of historical tool calls). The
 * DSH provider adapter does `JSON.parse(raw)` once and silently degrades a
 * non-object result to `{}`, so unwrap until an object/array appears; wrap
 * scalars so the call still shows its input.
 * @param raw - argument string.
 * @returns JSON object string.
 */
function normalizeArguments(raw) {
  const text = typeof raw === 'string' ? raw : '';
  if (text.trim() === '') return '{}';
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return JSON.stringify({ text });
  }
  for (let depth = 0; depth < 3 && typeof value === 'string'; depth += 1) {
    try {
      value = JSON.parse(value);
    } catch {
      break;
    }
  }
  if (typeof value === 'string') return JSON.stringify({ text: value });
  if (value === null || typeof value !== 'object') return JSON.stringify({ value });
  if (Array.isArray(value)) return JSON.stringify({ items: value });
  return JSON.stringify(value);
}

/**
 * Present a Codex tool call the way the DSH tool card can render it.
 *
 * Codex stores the whole program of its `exec` tool as one JSON string
 * (`{"text":"const r = await tools.exec_command({cmd:\"...\"})"}`). The card
 * prints `arguments` verbatim, so importing that string literally shows a wall
 * of escaped JSON. Unwrap the program into a readable object instead; other
 * tools keep their original argument object.
 * @param name - tool name from the source transcript.
 * @param argumentsJson - normalized argument JSON string.
 * @param source - provider id.
 * @returns argument JSON string for the stored tool-call block.
 */
function displayArguments(name, argumentsJson, source) {
  if (source !== 'codex') return argumentsJson;
  const kind = /^(?:functions.)?(exec|wait|command)$/.exec(name);
  if (kind === null) return argumentsJson;
  let value;
  try {
    value = JSON.parse(argumentsJson);
  } catch {
    return argumentsJson;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return argumentsJson;
  const program = typeof value.text === 'string' ? value.text : typeof value.input === 'string' ? value.input : '';
  if (program !== '') {
    // The DSH tool card summarizes known keys (command/cmd/text/...) and shows
    // the raw JSON for anything else. Codex's `exec` is a whole program, so
    // surface it under `command` and keep the program under `code` for the
    // expanded view instead of printing an escaped JSON blob.
    const { text: _omitText, input: _omitInput, ...rest } = value;
    const summarized = Object.keys(rest).length === 0 ? { command: program, code: program } : { command: program, code: program, ...rest };
    return JSON.stringify(summarized);
  }
  return argumentsJson;
}

/** Inline one tool call as compatible-mode text. */
function toolCallLine(block, argumentsJson, source) {
  const name = typeof block.name === 'string' && block.name !== '' ? block.name : 'tool';
  if (source === 'codex' && /^(?:functions\.)?(?:exec|wait|command)$/.test(name)) {
    try {
      const args = JSON.parse(argumentsJson);
      const content = name.endsWith('exec') && typeof args.text === 'string'
        ? args.text : name === 'command' && typeof args.command === 'string' ? args.command : JSON.stringify(args, null, 2);
      const limit = Math.max(COMPATIBLE_ARGS_MAX, 20_000);
      const visible = content.length <= limit ? content : content.slice(0, limit) + '\n…[工具参数已截断]';
      const ticks = String.fromCharCode(96);
      const longest = Math.max(0, ...(visible.match(/`+/g) || []).map(run => run.length));
      const fence = ticks.repeat(Math.max(3,longest+1));
      return '[工具调用] ' + name + (name === 'command' && args.cwd ? '（工作目录：'+args.cwd+'）' : '') + '\n\n' + fence + (name.endsWith('exec') ? 'javascript' : name === 'command' ? 'bash' : 'json') + '\n' + visible + '\n' + fence;
    } catch { /* Keep the original text if the arguments are not JSON. */ }
  }
  const args = argumentsJson.length <= COMPATIBLE_ARGS_MAX ? argumentsJson : `${argumentsJson.slice(0, COMPATIBLE_ARGS_MAX)}…`;
  return `[工具调用] ${name} ${args}`;
}

/**
 * The user-visible provenance note prepended to the first user message.
 *
 * It is deliberately a normal user-role text block, not a system message:
 * DSH composes its own system prompt per route (cwd, tools, preset, model) and
 * rewrites the protected system head on resume, so an imported prompt there
 * would be replaced or duplicated. User-role context notes are how the harness
 * itself injects context, and they survive every resume path.
 * @param conversation - normalized conversation.
 * @param options - writer options (carries the provider display label).
 * @returns the note text.
 */
function importNotice(conversation, options) {
  const rawLabel = options?.sourceLabel ?? conversation.source;
  const label = typeof rawLabel === 'string' && rawLabel !== '' ? rawLabel : '第三方 agent';
  return [
    `【导入说明】本会话由 ${label} 导入到 DeepSeek Harness。`,
    '历史中的工具调用与结果属于原 agent（工具名可能与当前 DSH 不同，例如 read_file_v2、run_terminal_command_v2、exec、mcp_*），仅作为历史记录；',
    '继续对话时请使用本会话当前实际提供的工具。',
    typeof conversation.cwd === 'string' && options?.cwd && conversation.cwd !== options.cwd
      ? ' 原会话工作目录：' + conversation.cwd + '；当前 DSH 工作区：' + options.cwd + '。' : '',
    typeof conversation.projectRoot === 'string' && options?.cwd && conversation.projectRoot !== options.cwd
      ? ' 原 Codex 项目目录：' + conversation.projectRoot + '。' : '',
  ].join('');
}

/** Inline one tool result as compatible-mode text. */
/**
 * Render a reasoning summary as a quote block.
 *
 * Codex summaries mix prose with fragments of the file being edited. A bare
 * line such as "# R200 visual disk ..." is a Python comment in the source but
 * a document heading once concatenated into Markdown. Quoting every line keeps
 * the shape of the summary without letting its content restyle the page.
 * @param text - reasoning summary.
 * @returns quoted block.
 */
function quotedReasoning(text) {
  const lines = String(text || "").split(/\r?\n/);
  return lines.map(line => line === "" ? ">" : "> " + line).join("\n");
}
/**
 * Fence arbitrary tool output so Markdown cannot reinterpret it.
 *
 * Codex returns diffs, patches and source files whose lines start with `#`,
 * `*` or `>`. Flattening that into a plain paragraph made DSH render a Python
 * comment such as `# R200 visual disk ...` as a document heading. Wrapping the
 * output in a fence longer than any backtick run inside it keeps every line
 * literal while preserving the text a reader needs.
 * @param output - raw tool output.
 * @returns output inside a code fence, or '' when there is nothing to show.
 */
function fencedOutput(output) {
  if (typeof output !== 'string' || output === '') return '';
  // Indented code is the fallback for content whose own indentation is
  // meaningful only after a fence; a fence is clearer for diffs and code.
  const ticks = String.fromCharCode(96);
  const longest = Math.max(0, ...(output.match(/`+/g) || []).map(run => run.length));
  const fence = ticks.repeat(Math.max(3, longest + 1));
  // A diff reads better with its own language tag, but the tag is cosmetic;
  // never let detection change the bytes a reader sees.
  const isDiff = /^(?:diff --git|@@ |--- a\/|\+{3} b\/)/m.test(output)
    || /^\s*[+-]{3} /m.test(output);
  const language = isDiff ? 'diff' : '';
  return fence + language + '\n' + output + '\n' + fence;
}

function toolResultLine(result) {
  const output = typeof result.output === 'string' ? result.output : '';
  const prefix = result.isError === true ? '[工具结果: 错误]' : '[工具结果]';
  if (output === '') return `${prefix} [没有输出]`;
  return `${prefix}\n\n${fencedOutput(output)}`;
}

/**
 * Build the session header and event log for one conversation.
 * @param conversation - normalized conversation from a provider.
 * @param options - `{ cwd, mode? }`; mode is `'full'` or `'compatible'`.
 * @returns `{ header, events }`.
 */

/**
 * Fold the older part of an imported session so it does not open at a million
 * tokens.
 *
 * Codex boundaries keep a large tail, so shadowing only the prefix before a
 * boundary still left hundreds of tool results visible. This adds one more
 * compaction that keeps the newest nodes within a character budget.
 *
 * The span must be a contiguous run of the UNPRUNED surface (compactions never
 * remove nodes from it) and must not cover the protected system head.
 */
// Visible-context cap for an imported session, in CHARACTERS (not tokens): a
// Chinese-heavy transcript costs about one token per character, so this is the
// conservative reading. Codex's own compaction threshold is unrelated — it comes
// from its model window and is not part of the export.
const DEFAULT_CONTEXT_BUDGET_CHARS = 300_000;

// Codex's own compaction keeps messages and drops tool output, so imported tool
// output competes with real dialogue for the visible budget. Cap it: the full
// text is not recoverable from Codex's context either, and a marker keeps the
// truncation honest.
const DEFAULT_TOOL_OUTPUT_CAP_CHARS = 1_500;

const SURFACE_EVENT_TYPES_LOCAL = new Set([
  'system/message',
  'user/message',
  'developer/message',
  'assistant/message',
  'tool/result',
]);

function blockTextOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => (typeof block?.type === 'string' && block.type === 'text' && typeof block.text === 'string' ? block.text : '')).join('');
}

function textLengthOf(event) {
  if (!event || !SURFACE_EVENT_TYPES_LOCAL.has(event.type)) return 0;
  const content = event.type === 'tool/result'
    ? (event.data?.message?.content ?? event.data?.content ?? event.data?.output)
    : event.type === 'user/message'
      ? event.data?.content
      : event.data?.message?.content;
  return blockTextOf(content).length;
}

function foldImportedContext(events, budget = DEFAULT_CONTEXT_BUDGET_CHARS) {
  const bySeq = new Map(events.map((event) => [event.seq, event]));
  const applyOp = (list, event) => {
    if (event.surfaceOp === 'append') { list.push(event.seq); return; }
    if (event.surfaceOp && typeof event.surfaceOp === 'object') {
      const start = list.indexOf(event.surfaceOp.startSeq);
      const end = list.indexOf(event.surfaceOp.endSeq);
      if (start >= 0 && end >= start) list.splice(start, end - start + 1, event.seq);
      else list.push(event.seq);
    }
  };

  // Unpruned surface. Both the validator and the loader reason in this order,
  // where a replacement event takes over the position of the range it replaced.
  const unpruned = [];
  for (const event of events) {
    if (SURFACE_EVENT_TYPES_LOCAL.has(event.type)) applyOp(unpruned, event);
  }

  const shadowed = new Set();
  for (const event of events) {
    if (event.type !== 'compaction/summary' && event.type !== 'compaction/prune') continue;
    const seqs = Array.isArray(event.data?.shadowedSeqs) ? event.data.shadowedSeqs : [];
    for (const seq of seqs) shadowed.add(seq);
  }

  const charsOf = (seq) => textLengthOf(bySeq.get(seq));
  const visibleCharsOf = (set) => {
    let total = 0;
    for (const seq of unpruned) if (!set.has(seq)) total += charsOf(seq);
    return total;
  };

  if (visibleCharsOf(shadowed) <= budget) return false;

  const headSeq = bySeq.get(unpruned[0])?.type === 'system/message' ? unpruned[0] : undefined;
  const startIndex = headSeq !== undefined ? 1 : 0;

  // Cut, then MEASURE. Choosing the cut from surface indices alone is not enough:
  // a node can sit at a low index while having been appended late, so an
  // index-only cut silently leaves it visible. Visible size only shrinks as the
  // span grows, so binary-search the smallest span that fits the budget — that
  // keeps as much recent history as the budget allows.
  const feasible = (index) => {
    const trial = new Set(shadowed);
    for (let cursor = startIndex; cursor <= index; cursor += 1) trial.add(unpruned[cursor]);
    return visibleCharsOf(trial) <= budget;
  };

  if (!feasible(unpruned.length - 1)) return false;

  let low = startIndex;
  let high = unpruned.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (feasible(mid)) high = mid;
    else low = mid + 1;
  }
  const foldSeqs = unpruned.slice(startIndex, low + 1);
  if (foldSeqs.length === 0) return false;

  const newlyHidden = foldSeqs.filter((seq) => !shadowed.has(seq));

  let foldedMessages = 0;
  let foldedTools = 0;
  const prompts = [];
  for (const seq of newlyHidden) {
    const event = bySeq.get(seq);
    if (!event) continue;
    if (event.type === 'tool/result') { foldedTools += 1; continue; }
    foldedMessages += 1;
    if (event.type === 'user/message') {
      const text = blockTextOf(event.data?.content).replace(/\s+/g, ' ').trim();
      if (text !== '' && !text.startsWith('<system-reminder>') && !text.startsWith('[dsh-')) prompts.push(text.slice(0, 120));
    }
  }

  const shadowedChars = foldSeqs.reduce((total, seq) => total + charsOf(seq), 0);
  const summaryText = [
    '<compacted-summary>',
    `这段对话是从别处导入的，较早部分已折叠：${foldedMessages} 条消息、${foldedTools} 条工具输出。`,
    prompts.length > 0 ? '用户先后要求过：' : '',
    ...prompts.slice(-12).map((prompt) => '- ' + prompt),
    '需要某段细节时，请用户指明回溯范围。',
    '</compacted-summary>',
  ].filter((line) => line !== '').join('\n');

  let seqCounter = events.length > 0 ? events[events.length - 1].seq : -1;
  const push = (type, data) => {
    seqCounter += 1;
    events.push({ type, seq: seqCounter, time: Date.now(), data });
  };
  // A compaction belongs to the currently open turn, or to none when the log
  // ends after turn/end.
  let openTurn = null;
  for (const event of events) {
    if (event.type === 'turn/start' && typeof event.data?.turn === 'number') openTurn = event.data.turn;
    else if (event.type === 'turn/end') openTurn = null;
  }

  const compactionId = 'import-budget-' + seqCounter;
  push('compaction/start', { compactionId, turn: openTurn });
  push('compaction/summary', {
    compactionId,
    summary: [{ type: 'text', text: summaryText }],
    shadowedRange: { start: foldSeqs[0], end: foldSeqs[foldSeqs.length - 1] },
    shadowedSeqs: foldSeqs,
    shadowedTokenCount: Math.round(shadowedChars / 3.6),
    provider: 'import',
    model: 'budget-compact',
  });
  push('compaction/end', { compactionId, turn: openTurn });
  return true;
}

export function buildSessionPlan(conversation, options) {
  const mode = options?.mode === 'compatible' ? 'compatible' : 'full';
  const createdAt = safeTime(conversation.createdAt, Date.now());
  const header = {
    // The persistence seam stores the current logical header shape, which
    // includes the format version (4 today); the backend stamps it physically.
    version: 4,
    id: `session-${randomUUID()}`,
    createdAt,
    cwd: options.cwd,
    isSeeded: false,
    delegationDepth: 0,
  };

  const events = [];
  let seq = 0;
  /** Append one event and return it. */
  const push = (type, data, time, surfaceOp) => {
    const event = { type, seq: seq++, time: safeTime(time, createdAt), data };
    if (surfaceOp !== undefined) event.surfaceOp = surfaceOp;
    events.push(event);
    return event;
  };
  const title = cleanTitle(conversation.title, `导入的对话 ${String(conversation.id).slice(0, 8)}`);
  const notice = options?.importNotice === false ? null : importNotice(conversation, options);
  let noticeWritten = notice === null;
  const usedCallIds = new Map();
  let titleWritten = false;
  let systemHeadWritten = false;
  let turnNumber = 0;

  for (const turn of conversation.turns) {
    turnNumber += 1;
    const turnTime = safeTime(turn.at, createdAt);
    push('turn/start', { turn: turnNumber }, turnTime);

    let stepNumber = 1;
    let stepStarted = false;
    let lastTime = turnTime;
    const startStep = (time) => {
      push('step/start', { turn: turnNumber, step: stepNumber }, time);
      // DSH v4 requires a protected `system/message` surface head: the
      // agent-loop appends a system prompt on resume, and cold readers reject
      // any later system node whose head is not protected. An empty head
      // projects to no wire message but claims surface node 0.
      if (!systemHeadWritten) {
        push(
          'system/message',
          {
            turn: turnNumber,
            step: stepNumber,
            message: { id: randomUUID(), role: 'system', source: { kind: 'system-prompt' }, content: [] },
          },
          time,
          'append',
        );
        systemHeadWritten = true;
      }
      stepStarted = true;
      lastTime = time;
    };
    const endStep = (time) => {
      if (!stepStarted) return;
      push('step/end', { turn: turnNumber, step: stepNumber }, time);
      stepStarted = false;
      lastTime = time;
    };
    const nextStep = (time) => {
      endStep(time);
      stepNumber += 1;
      startStep(time);
    };

    // The user prompt opens the turn's first step.
    if (turn.user !== null) {
      startStep(turnTime);
      const content = [];
      if (!noticeWritten) {
        content.push({ type: 'text', text: notice });
        noticeWritten = true;
      }
      for (const block of turn.user.content) content.push(block);
      const message = {
        role: 'user',
        source: { kind: 'user' },
        content,
        id: randomUUID(),
      };
      push('user/message', message, turnTime, 'append');
      if (!titleWritten) {
        // A user-sourced title must carry no source message seqs; the title is
        // the conversation's own name, not a model-generated one.
        push('session/title', { title, messageSeqs: [], source: { kind: 'user' } }, turnTime);
        titleWritten = true;
      }
    }

    let firstRun = true;
    for (const run of turn.runs) {
      const runTime = safeTime(run.at, lastTime);
      if (!stepStarted) {
        startStep(runTime);
      } else if (!firstRun) {
        nextStep(runTime);
      }
      firstRun = false;

      if (mode === 'compatible') {
        // One plain assistant message per model round. This mode makes resumed
        // requests safe (no foreign tool_use ids, no unsigned thinking wire
        // blocks) — it does NOT drop content: text, reasoning, tool calls and
        // results are all kept, just flattened to text.
        const lines = [];
        for (const block of run.blocks) {
          if (block.type === 'text') lines.push(block.text);
          else if (block.type === 'reasoning') lines.push(`【思考】\n\n${quotedReasoning(block.text)}`);
          else if (block.type === 'tool-call') lines.push(toolCallLine(block, normalizeArguments(block.arguments), conversation.source));
        }
        for (const result of run.toolResults) lines.push(toolResultLine(result));
        const text = lines.filter((line) => typeof line === 'string' && line.trim() !== '').join('\n\n');
        if (text !== '') {
          push(
            'assistant/message',
            {
              turn: turnNumber,
              step: stepNumber,
              message: {
                id: randomUUID(),
                role: 'assistant',
                source: modelSource(conversation),
                content: [{ type: 'text', text }],
              },
              stream: [],
            },
            runTime,
            'append',
          );
        }
        lastTime = runTime;
        continue;
      }

      // ── faithful mode ────────────────────────────────────────────────────
      const content = [];
      const callIds = [];
      // The v4 loader requires `tool/call` to repeat the name and arguments the
      // assistant message advertised, byte for byte; the result's own arguments
      // are a different field, so keep the advertised pair keyed by call id.
      const advertised = new Map();
      for (const block of run.blocks) {
        if (block.type === 'tool-call') {
          const id = sanitizeCallId(block.id, usedCallIds);
          callIds.push(id);
          const shown = displayArguments(block.name, normalizeArguments(block.arguments), conversation.source);
          advertised.set(id, { name: block.name, arguments: shown });
          content.push({ type: 'tool-call', id, name: block.name, arguments: shown });
        } else if (block.type === 'reasoning') {
          content.push({ type: 'reasoning', text: block.text });
        } else if (block.type === 'text') {
          content.push({ type: 'text', text: block.text });
        }
      }
      if (content.length > 0) {
        push(
          'assistant/message',
          {
            turn: turnNumber,
            step: stepNumber,
            message: {
              id: randomUUID(),
              role: 'assistant',
              source: modelSource(conversation),
              content,
            },
            stream: [],
          },
          runTime,
          'append',
        );
      }
      let resultIndex = 0;
      for (const result of run.toolResults) {
        const resultTime = safeTime(result.at, runTime);
        const id = resultIndex < callIds.length ? callIds[resultIndex] : sanitizeCallId(result.callId, usedCallIds);
        resultIndex += 1;
        const rawText = typeof result.output === 'string' && result.output !== '' ? result.output : '[没有输出]';
        const cap = Number.isFinite(options?.toolOutputCapChars) && options.toolOutputCapChars > 0
          ? Math.floor(options.toolOutputCapChars)
          : DEFAULT_TOOL_OUTPUT_CAP_CHARS;
        const text = rawText.length > cap
          ? rawText.slice(0, cap) + String.fromCharCode(10) + '…（导入时截断：原始 ' + rawText.length + ' 字符）'
          : rawText;
        // v4 tracks an advertised → started → settled tool lifecycle: the
        // assistant message advertises the call, `tool/call` starts it, and
        // `tool/result` settles it. The event is trace-only (no surfaceOp).
        const announced = advertised.get(id);
        push(
          'tool/call',
          {
            turn: turnNumber,
            step: stepNumber,
            callId: id,
            name: announced !== undefined ? announced.name : result.name,
            arguments: announced !== undefined
              ? announced.arguments
              : displayArguments(result.name, normalizeArguments(result.arguments), conversation.source),
          },
          resultTime,
        );
        push(
          'tool/result',
          {
            turn: turnNumber,
            step: stepNumber,
            message: {
              id: randomUUID(),
              role: 'tool',
              source: { kind: 'tool', callId: id },
              toolCallId: id,
              content: [{ type: 'text', text }],
              ...(result.isError === true ? { isError: true } : {}),
            },
          },
          resultTime,
          'append',
        );
        lastTime = resultTime;
      }
      lastTime = Math.max(lastTime, runTime);
    }
    endStep(lastTime);
    push('turn/end', { turn: turnNumber, reason: { kind: 'completed' } }, lastTime);
  }

  // A transcript with no title event still needs one for the history list.
  if (!titleWritten) push('session/title', { title, messageSeqs: [], source: { kind: 'user' } }, createdAt);
  // Reproduce Codex's own context boundaries. Every message stays in the log;
  // the shadow list only changes what a resumed model is shown.
  if (Array.isArray(conversation.boundaries) && conversation.boundaries.length > 0) {
    const last = conversation.boundaries[conversation.boundaries.length - 1];
    const tail = last.messages || [];
    // Only reuse a boundary whose surviving tail still carries real dialogue.
    // Several Codex windows keep nothing but environment messages; shadowing
    // with those would leave the reader looking at an empty conversation.
    const dialogue = tail.filter(entry => entry.role === 'user' && entry.text.length > 120);
    const reusable = dialogue.length > 0 && tail.length >= 4;
    if (reusable) {
      const cutoff = safeTime(last.at, createdAt);

      // The v4 format validates shadowedSeqs as an exact, contiguous slice of the
      // current surface: the appended nodes of these five event types, in order.
      // Selecting only user/assistant messages produced a sparse list that the
      // loader rejected, so the span is taken straight from the surface array.
      const surface = events
        .filter(event => event.surfaceOp === 'append' && SURFACE_EVENT_TYPES.has(event.type))
        .map(event => event.seq);
      // A system/message that opens the surface is protected and cannot be shadowed.
      const headEvent = surface.length > 0 ? events[surface[0]] : undefined;
      const headProtected = headEvent !== undefined && headEvent.type === 'system/message';
      const firstShadowable = headProtected ? 1 : 0;

      // Keep the newest surface nodes live; the boundary's own tail decides how
      // many, clamped so at least one node stays shadowed.
      //
      // `tail.length` counts MESSAGES, not surface nodes. Treating it as a node
      // count kept only a handful of messages while dragging in every tool
      // result of the region — the opposite of what Codex kept. Locate the
      // boundary at the message instead: the first live node is the
      // `tail.length`-th message from the end.
      const messageSeqs = surface.filter(seq => {
        const type = events[seq]?.type;
        return type === 'user/message' || type === 'assistant/message';
      });
      const maximumShadowable = surface.length - firstShadowable;
      let lastShadowed;
      if (messageSeqs.length > tail.length) {
        const firstLiveMessage = messageSeqs[messageSeqs.length - tail.length];
        lastShadowed = surface.indexOf(firstLiveMessage) - 1;
      } else {
        // Fewer messages in the transcript than Codex kept: fall back to keeping
        // the newest nodes, clamped so at least one node stays shadowed.
        const keepLast = Math.min(Math.max(tail.length, 1), maximumShadowable - 1);
        lastShadowed = surface.length - keepLast - 1;
      }
      const shadowed = maximumShadowable >= 2 && lastShadowed >= firstShadowable
        ? surface.slice(firstShadowable, lastShadowed + 1)
        : [];

      if (shadowed.length > 0) {
        // Every compaction Codex performed is part of the memory it carried
        // forward. Only the last one decides the boundary, but the earlier
        // replacement histories are the only copy of what those compactions kept
        // — the transcript no longer contains it — so carry them all.
        const renderTail = (entries) => entries
          .map(entry => (entry.role === 'user' ? '**User:** ' : '**Assistant:** ') + entry.text)
          .join(String.fromCharCode(10) + String.fromCharCode(10));
        const windows = conversation.boundaries;
        const summaryLines = windows
          .map((boundary, index) => {
            const body = renderTail(boundary.messages || []);
            if (body === '') return '';
            if (windows.length === 1) return body;
            const label = '## Codex 压缩 #' + (index + 1)
              + (typeof boundary.window === 'number' ? '（window ' + boundary.window + '）' : '');
            return label + String.fromCharCode(10, 10) + body;
          })
          .filter(line => line !== '')
          .join(String.fromCharCode(10, 10) + '---' + String.fromCharCode(10, 10));
        const compactionId = randomUUID();
        push('compaction/start', { compactionId, turn: null }, cutoff);
        push('compaction/summary', {
          compactionId,
          summary: [{ type: 'text', text: '<compacted-summary>' + String.fromCharCode(10, 10) + summaryLines + String.fromCharCode(10, 10) + '</compacted-summary>' }],
          shadowedRange: { start: shadowed[0], end: shadowed[shadowed.length - 1] },
          shadowedSeqs: shadowed,
          shadowedTokenCount: 0,
          provider: conversation.source,
          model: 'imported',
        }, cutoff);
        push('compaction/end', { compactionId, turn: null }, cutoff);
      }
    }
  }

  // Keep the imported session usable: fold old history to a token budget.
  try { foldImportedContext(events, options?.contextBudgetChars) } catch { /* 折叠是优化，失败不影响导入 */ }

  return { header, events, mode };
}

/**
 * Write one conversation through the persistence seam.
 * @param persistence - `ctx.sessionPersistence` service.
 * @param conversation - normalized conversation.
 * @param options - `{ cwd, mode? }`.
 * @returns `{ sessionId, eventCount, plan }`.
 */
export async function writeSession(persistence, conversation, options) {
  const plan = buildSessionPlan(conversation, options);
  const { header, events } = plan;
  const handle = await persistence.create(header);
  try {
    await handle.append(events);
    await handle.flush();
  } finally {
    await handle.close();
  }
  return { sessionId: header.id, eventCount: events.length, plan };
}
