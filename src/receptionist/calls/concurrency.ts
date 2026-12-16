const slots = new Map<string, number>();

/** How many calls for this school are in progress in this process. */
export function acquireClientSlot(clientId: string, max: number): boolean {
  const current = slots.get(clientId) ?? 0;
  if (current >= max) return false;
  slots.set(clientId, current + 1);
  return true;
}

export function releaseClientSlot(clientId: string): void {
  const current = slots.get(clientId) ?? 0;
  if (current <= 1) slots.delete(clientId);
  else slots.set(clientId, current - 1);
}

export function resetClientSlotsForTests(): void {
  slots.clear();
}
