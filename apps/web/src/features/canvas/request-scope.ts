export type CanvasRequestTicket = { epoch: number; operation: string; generation: number };
export class CanvasRequestScope {
  private key = "";
  private epoch = 0;
  private generations = new Map<string, number>();
  update(key: string): void { if (key !== this.key) { this.key = key; this.epoch++; this.generations.clear(); } }
  begin(operation: string): CanvasRequestTicket {
    const generation = (this.generations.get(operation) ?? 0) + 1;
    this.generations.set(operation, generation);
    return { epoch: this.epoch, operation, generation };
  }
  isCurrent(ticket: CanvasRequestTicket): boolean { return ticket.epoch === this.epoch && this.generations.get(ticket.operation) === ticket.generation; }
  invalidate(): void { this.epoch++; this.generations.clear(); }
}
