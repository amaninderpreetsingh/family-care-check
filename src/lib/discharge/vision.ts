/**
 * Reads the place names in a photo of the hospital's list, on this device only:
 * the photo is never uploaded. null: couldn't read it.
 *
 * A stub until UD2 adds Tesseract.js, so every photo gets the "couldn't read" message.
 */
export async function readNames(_photo: Blob): Promise<string[] | null> {
  return null;
}
