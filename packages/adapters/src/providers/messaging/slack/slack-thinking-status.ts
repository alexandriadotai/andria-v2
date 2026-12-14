export interface SlackThinkingStatus {
  status: string;
  loadingMessages: string[];
}

/**
 * Derive concise, question-specific Slack assistant status copy so Slack does not
 * rotate through the same hardcoded phrases on every request.
 */
export function buildSlackThinkingStatus(question?: string): SlackThinkingStatus {
  const q = (question ?? "").toLowerCase();

  if (/\b(angle|cac|roas|spend|campaign|adset|ad set|meta|tiktok|cpm|ctr|cpa|creative|scale|cut)\b/.test(q)) {
    return {
      status: "is analyzing ad performance...",
      loadingMessages: [
        "Pulling ad performance data...",
        "Comparing spend and efficiency...",
        "Synthesizing recommendations...",
      ],
    };
  }

  if (/\b(funnel|posthog|checkout|drop-?off|conversion|cohort|retention|signup|activation)\b/.test(q)) {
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
      loadingMessages: [
        "Preparing dataset...",
        "Compiling visual...",
        "Formatting reply...",
      ],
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
