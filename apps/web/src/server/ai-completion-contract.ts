/** Sanitized metadata. Provider destinations, request text and responses are private. */
export type AiCompletionDiagnostics = Readonly<{
  provider: "openai" | "openrouter" | "deepseek" | "compatible";
  elapsedMs: number;
  calls: 0 | 1;
  usage: { promptTokens: number | null; completionTokens: number | null; totalTokens: number | null } | null;
}>;
