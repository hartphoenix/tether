export function listenerCollisionMessage(previousPort: number, port: number): string {
  return `Port ${previousPort} was in use, so Tether started on port ${port}. Agents can't reach Tether until you run tether setup.`;
}
