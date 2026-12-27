/** Only ESRCH proves absence; invalid PIDs and all other errors retain the reservation. */
export function ownerPidIsProvablyDead(pid: number | null): boolean {
  if (pid === null || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'ESRCH';
  }
}
