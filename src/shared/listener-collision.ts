/** `command` names setup as the reader can run it: in full for a page, as the CLI would for a terminal. */
export function listenerCollisionMessage(previousPort: number, port: number, command: string): string {
  return `Port ${previousPort} was in use, so Tether started on port ${port}. Agents can't reach Tether until you run ${command}.`;
}
