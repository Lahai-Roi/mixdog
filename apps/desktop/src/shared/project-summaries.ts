/** `project/list` as the contract's project rows (the core's rows also carry `hidden` and `lastUsedAt`). */
export const projectSummaries = (reply: unknown): Array<{ name: string; path: string; alias: string | null }> =>
  (reply as { projects: Array<{ name: string; path: string; alias: string | null }> }).projects.map(
    ({ name, path, alias }) => ({
      name,
      path,
      alias,
    })
  );
