export const manuscriptTypes = ".txt,.md,.markdown,.docx,.epub,.pdf";
export const manuscriptLimit = 260 * 1024 ** 2;

// A newly created project's file lives in the in-memory query cache only until
// its normal import dialog takes over. Browser history holds just the receipt.
export const pendingManuscript = (user: string, project: string, receipt: string) =>
  ["pending-manuscript", user, project, receipt] as const;

// Keep an unfinished upload recoverable through refresh. Book bytes stay in this browser.
function database() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("inspiration-book-uploads", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("files");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function importDraft(
  key: string,
  file?: File | null,
): Promise<File | undefined> {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(
        "files",
        file === undefined ? "readonly" : "readwrite",
      );
      const store = tx.objectStore("files");
      const request =
        file === undefined
          ? store.get(key)
          : file === null
            ? store.delete(key)
            : store.put(file, key);
      tx.oncomplete = () =>
        resolve(request.result instanceof File ? request.result : undefined);
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
