// UI controls and reply text are observed in separate calls. A marker that
// disappears during the read cannot certify the sampled text.
export async function completedSample<T>(done: () => Promise<boolean>, read: () => Promise<T | undefined>): Promise<T | undefined> {
  if (!await done()) return undefined;
  const candidate = await read();
  return candidate !== undefined && await done() ? candidate : undefined;
}
