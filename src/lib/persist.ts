/**
 * Asking the browser not to throw the ledger away.
 *
 * By default a browser may clear a site's storage when the device runs low,
 * without a word. This asks it to leave ours alone. Some decide on their own
 * and some ask the user, so call it only once there is something to lose — a
 * prompt on first launch is a prompt about nothing.
 *
 * A no is not worth reporting: there is nothing the user can do with it, and
 * the backup screen already says to keep a copy elsewhere.
 */
export async function keepStorage(): Promise<void> {
  const storage = navigator.storage;
  try {
    if (await storage?.persisted?.()) return;
    await storage?.persist?.();
  } catch {
    // The same as a no.
  }
}
