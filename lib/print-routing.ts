// Catch common misroutes before creating a task. Free text alone cannot
// enforce the boundary, so agent runs also lose the legacy helper.
export function requestsNativePrint(title: string, instructions: string) {
  const imperative =
    /(?:^|[.!?\n]\s*|\bplease\s+)(?:re)?print\b(?!\s+(?:routing|support|settings|diagnostics|integration|status|workflow|preview|queue|job status)\b)/i;
  const document =
    /\b(?:re)?print\s+(?:this|that|the|a|an|my|one|another|two|these|it|on|to|attached|\S+\.(?:pdf|png|jpe?g|webp))\b/i;
  const dispatch =
    /\b(?:send|submit|queue|route)\b[^\n]{0,120}\b(?:to (?:the )?(?:office printer|printer)|print job|for printing)\b/i;
  return [title, instructions].some(
    (part) =>
      imperative.test(part.trim()) ||
      document.test(part) ||
      dispatch.test(part),
  );
}
