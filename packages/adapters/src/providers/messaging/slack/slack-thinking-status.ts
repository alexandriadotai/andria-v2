interface SlackThinkingStatus {
  status: string;
  loadingMessages: string[];
}

/**
 * Derive concise, question-specific Slack assistant status copy so Slack does not
 * rotate through the same hardcoded phrases on every request.
 */
export function buildSlackThinkingStatus(question?: string): SlackThinkingStatus {
  const q = (question ?? "").toLowerCase();

  if (
    /\b(angle|cac|roas|spend|campaign|adset|ad set|meta|tiktok|cpm|ctr|cpa|creative|scale|cut)\b/.test(
      q,
    )
  ) {
    return {
      status: "is analyzing ad performance...",
      loadingMessages: [
        "Pulling ad performance data...",
        "Comparing spend and efficiency...",
        "Synthesizing recommendations...",
      ],
    };
  }

  if (
    /\b(funnel|posthog|checkout|drop-?off|conversion|cohort|retention|signup|activation)\b/.test(q)
  ) {
    return {
      status: "is checking funnel telemetry...",
      loadingMessages: [
        "Querying funnel events...",
        "Checking step-by-step conversion...",
        "Summarizing findings...",
      ],
    };
  }

  if (/\b(chart|graph|plot|scatter|waterfall|combo|line chart|bar chart|visual)\b/.test(q)) {
    return {
      status: "is building the chart...",
      loadingMessages: ["Preparing dataset...", "Compiling visual...", "Formatting reply..."],
    };
  }

  if (/\b(creator|influencer|rebook|outreach|brief|whitelist|ugc|agency|rate|talent)\b/.test(q)) {
    return {
      status: "is reviewing creator data...",
      loadingMessages: [
        "Checking creator history...",
        "Evaluating fit and performance...",
        "Preparing recommendations...",
      ],
    };
  }

  if (/\b(compliance|policy|claim|fda|legal|editorial|copy|review|approve|guideline)\b/.test(q)) {
    return {
      status: "is checking brand guidelines...",
      loadingMessages: [
        "Checking brand rules & policies...",
        "Reviewing claims and framing...",
        "Drafting compliant options...",
      ],
    };
  }

  if (/\b(notion|drive|doc|sheet|deck|slide|roadmap|hub|queue|supabase)\b/.test(q)) {
    return {
      status: "is searching workspace docs...",
      loadingMessages: [
        "Checking connected workspace sources...",
        "Pulling relevant records...",
        "Summarizing takeaways...",
      ],
    };
  }

  return {
    status: "is thinking...",
    loadingMessages: [
      "Reviewing your question...",
      "Checking connected sources...",
      "Drafting response...",
    ],
  };
}

const TRIVIAL_ACK_RE =
  /^(?:hi|hey|hello|ok|okay|k|yes|yep|yeah|no|nope|thanks|thank you|thx|ty|done|cool|got it|sounds good|sure|approved?|cancel|stop)[!.?]*$/i;

/**
 * Build an immediate (<3s) Slack acknowledgement echoing the user's question,
 * inferred time window, and realistic ETA — returns null for short/trivial messages.
 */
const LEADING_PLAIN_MENTION_RE =
  /^(?:@[A-Za-z0-9._-]+(?:\s+[A-Z][A-Za-z0-9._-]*){0,2}\s*[-:–—,]?\s*)+/;

export function buildSlackQuestionAck(question?: string): string | null {
  if (!question) return null;
  const cleaned = question
    .replace(/<@[A-Z0-9]+(?:\|[^>]+)?>/g, " ")
    .replace(/^\s*[-:–—]\s*/, "")
    .replace(LEADING_PLAIN_MENTION_RE, "")
    .replace(/(?<![\w.])@[A-Za-z0-9._-]+/g, "")
    .replace(/^\s*[-:–—]\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length < 18 || TRIVIAL_ACK_RE.test(cleaned)) return null;

  const lower = cleaned.toLowerCase();
  const hasExplicitWindow =
    /\b(last \d+\s*(?:days?|d|weeks?|w|months?|m)|past \d+\s*(?:days?|d|weeks?|w)|yesterday|today|this week|last week|mtd|ytd|q[1-4]|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s+\d{1,2})\b/i.test(
      cleaned,
    );
  const windowNote = hasExplicitWindow ? "" : ", using the default window";

  const isDeepAnalysis =
    /\b(angle|creative|funnel|reconcile|cohort|1,?000|ship|audit|compare|attribution|breakdown|across|all ads|posthog)\b/.test(
      lower,
    );
  const eta = isDeepAnalysis
    ? "This usually takes 45–90 seconds."
    : "This usually takes 15–30 seconds.";

  // Trim politely while keeping full questions intact so trailing clauses are not cut off.
  const rawFocus = cleaned
    .replace(
      /^(?:can you |could you |please |hey |what'?s |whats |show me |tell me |give me )/i,
      "",
    )
    .replace(/\?+/g, "")
    .replace(/[.!]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
  const focus =
    rawFocus.length <= 280
      ? rawFocus
      : rawFocus
          .slice(0, 280)
          .replace(/\s+\S*$/, "")
          .replace(/[,;:\-–—(]+$/, "")
          .trim();
  if (!focus) return null;

  return `Looking into ${focus}${windowNote}. ${eta}`;
}
