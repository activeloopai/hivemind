/**
 * A shell command that prints `body` exactly, with no expansion: the body goes
 * in single quotes, and each `'` in it becomes `'\''`. Every hook that answers a
 * memory read by rewriting the agent's shell command must use this. The body is
 * text that teammates wrote (docs, sessions, skills), so a heredoc or a double
 * quote would let that text end the quoting and run as a command.
 */
export function safeEchoCommand(body: string): string {
  const escaped = body.replace(/'/g, `'\\''`);
  return `printf '%s\\n' '${escaped}'`;
}
