/**
 * UAS — debug log (CC-010 debug tools).
 *
 * `UAS_DEBUG=hooks,tools,provider` (or `*`) writes one line per hook run,
 * tool call or model call to stderr, such as
 * `[uas:hooks] PreToolUse plugin:demo blocked 1ms: .env is read-only`.
 * Lines carry names, outcomes and times only: never prompts, tool input or
 * file content, so a log is safe to paste into an issue.
 */

export type DebugArea = 'hooks' | 'tools' | 'provider';

/** True when `UAS_DEBUG` names this area, or is `*` or `1`. Read on each call. */
export function debugOn(area: DebugArea, env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env['UAS_DEBUG'];
  if (value === undefined || value === '') return false;
  const areas = value.split(',').map((a) => a.trim());
  return areas.includes('*') || areas.includes('1') || areas.includes(area);
}

export function debug(area: DebugArea, message: string): void {
  if (debugOn(area)) process.stderr.write(`[uas:${area}] ${message}\n`);
}

/** An error text cut to one short line. */
export function short(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}
