/**
 * 聚合一个会话的用量与最近一次模型请求的上下文占用。
 *
 * 单次回答可以包含多轮工具调用；总用量按全部轮次累计，但“上下文已用”描述的是
 * 最后一次请求带入模型的上下文，因此必须取最后一次请求的输入 token，而不能把
 * 前面工具轮次重复计入的输入累加起来。
 */
export async function getSessionMetrics(pool, userId, sessionId) {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS generations,
      coalesce(sum(coalesce(model_rounds,1)),0)::int AS steps,
      coalesce(sum(coalesce(input_tokens,0)),0)::int AS input_tokens,
      coalesce(sum(coalesce(output_tokens,0)),0)::int AS output_tokens,
      coalesce(sum(coalesce(cache_read_input_tokens,0)),0)::int AS cache_read_input_tokens,
      coalesce(sum(coalesce(cache_creation_input_tokens,0)),0)::int AS cache_creation_input_tokens,
      coalesce(sum(coalesce(input_tokens,0)+coalesce(cache_read_input_tokens,0)+coalesce(cache_creation_input_tokens,0)),0)::int AS prompt_tokens,
      coalesce(sum(coalesce(duration_ms,0)),0)::int AS duration_ms,
      coalesce(sum(coalesce(tool_time_ms,0)),0)::int AS tool_time_ms,
      coalesce(sum(coalesce(generation_time_ms,0)),0)::int AS generation_time_ms,
      avg(first_content_ms)::float AS avg_first_token_ms,
      (SELECT coalesce(input_tokens,0)+coalesce(cache_read_input_tokens,0)+coalesce(cache_creation_input_tokens,0)
       FROM generations WHERE user_id=$1 AND session_id=$2 AND status='completed' ORDER BY started_at DESC LIMIT 1)::int AS current_prompt_tokens,
      (SELECT coalesce(context_tokens,
         CASE WHEN system_tokens IS NOT NULL AND tools_tokens IS NOT NULL AND message_tokens IS NOT NULL
              THEN system_tokens + tools_tokens + message_tokens
              ELSE coalesce(input_tokens,0)+coalesce(cache_read_input_tokens,0)+coalesce(cache_creation_input_tokens,0)
         END)
       FROM generations WHERE user_id=$1 AND session_id=$2 AND status='completed' ORDER BY started_at DESC LIMIT 1)::int AS current_context_tokens,
      (SELECT context_window FROM generations WHERE user_id=$1 AND session_id=$2 AND status='completed' ORDER BY started_at DESC LIMIT 1) AS context_window,
      (SELECT system_tokens FROM generations WHERE user_id=$1 AND session_id=$2 AND status='completed' ORDER BY started_at DESC LIMIT 1) AS system_tokens,
      (SELECT tools_tokens FROM generations WHERE user_id=$1 AND session_id=$2 AND status='completed' ORDER BY started_at DESC LIMIT 1) AS tools_tokens,
      (SELECT message_tokens FROM generations WHERE user_id=$1 AND session_id=$2 AND status='completed' ORDER BY started_at DESC LIMIT 1) AS message_tokens
     FROM generations WHERE user_id=$1 AND session_id=$2 AND status='completed'`,
    [userId, sessionId]
  )
  const row = rows[0] ?? {}
  const generations = Number(row.generations ?? 0)
  const promptTokens = Number(row.prompt_tokens ?? 0)
  const outputTokens = Number(row.output_tokens ?? 0)
  const cacheReadTokens = Number(row.cache_read_input_tokens ?? 0)
  const generationTimeMs = Number(row.generation_time_ms ?? 0)
  const durationMs = Number(row.duration_ms ?? 0)
  const toolTimeMs = Number(row.tool_time_ms ?? 0)
  const context =
    row.current_context_tokens == null
      ? null
      : {
          used: Number(row.current_context_tokens),
          window: row.context_window == null ? null : Number(row.context_window),
          system: row.system_tokens == null ? null : Number(row.system_tokens),
          tools: row.tools_tokens == null ? null : Number(row.tools_tokens),
          messages: row.message_tokens == null ? null : Number(row.message_tokens),
        }
  return {
    generations,
    steps: Number(row.steps ?? generations),
    input_tokens: Number(row.input_tokens ?? 0),
    prompt_tokens: promptTokens,
    output_tokens: outputTokens,
    total_tokens: promptTokens + outputTokens,
    cache_read_input_tokens: cacheReadTokens,
    cache_creation_input_tokens: Number(row.cache_creation_input_tokens ?? 0),
    cache_hit_rate_pct: promptTokens > 0 ? (cacheReadTokens * 100) / promptTokens : null,
    avg_first_token_ms: row.avg_first_token_ms == null ? null : Number(row.avg_first_token_ms),
    tps: generationTimeMs > 0 ? (outputTokens * 1000) / generationTimeMs : null,
    llm_time_ms: Math.max(0, durationMs - toolTimeMs),
    tool_time_ms: toolTimeMs,
    context,
    // 兼容早期调用方：仍返回最近一次请求的累计输入与平均速度字段。
    current_prompt_tokens:
      row.current_prompt_tokens == null ? null : Number(row.current_prompt_tokens),
    context_window: row.context_window == null ? null : Number(row.context_window),
    avg_tps: generationTimeMs > 0 ? (outputTokens * 1000) / generationTimeMs : null,
  }
}
