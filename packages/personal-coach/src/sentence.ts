/** A value that ends in its own stop ("41 стор.") already ends the sentence. */
export const oneStop = (text: string): string => text.replace(/(?<!\.)\.\.(?=\s|$)/g, ".");
