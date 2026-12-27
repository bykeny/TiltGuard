/**
 * Random UUID (v4). React Native has no `crypto.randomUUID`, and these ids only
 * have to be unique among one session's matches, not unguessable.
 */
export function randomUuid(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (placeholder) => {
    const nibble = Math.floor(Math.random() * 16);
    return (placeholder === 'x' ? nibble : (nibble & 0x3) | 0x8).toString(16);
  });
}
