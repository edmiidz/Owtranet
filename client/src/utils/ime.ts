/**
 * True when a keydown belongs to an input method editor (Japanese, Chinese,
 * Korean…), e.g. the Enter that confirms a conversion. Such keys must not send,
 * save or cancel anything.
 *
 * Safari ends the composition before it fires that Enter's keydown, so
 * `isComposing` is already false there; only the legacy keyCode 229 marks it.
 *
 * Takes a native event: from a React handler pass `e.nativeEvent`.
 */
export function isImeKeyEvent(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === 229;
}
