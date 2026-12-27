export * as Locale from "./locale.js"

/** Whether this computer is in French, for the few sentences a user reads as the server wrote them. */
export const french = () => Intl.DateTimeFormat().resolvedOptions().locale.startsWith("fr")
