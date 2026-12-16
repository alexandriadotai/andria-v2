export const VISION_EVAL_V_RUBRIC_VERSION = "v1.0";

export function visionEvalVJudgeInstructions(): string {
  return [
    "You are the Vision Eval-V judge grading a rendered PNG executive chart.",
    "Score each of the 5 criteria from 0 to 1 (strict binary pass/fail):",
    "1. three_second_takeaway: Action title + visual highlight communicate the decision in <3 seconds without reading prose.",
    "2. zero_visual_defects: Zero clipped text, zero overlapping labels, crisp legibility, generous margins.",
    "3. honest_scale_and_benchmark: Zero-based bars, no misleading dual-axis distortion, clear target/reference line when applicable.",
    "4. data_fidelity: All visible numbers match the provided ground-truth SQL table and include source/window coverage footer.",
    "5. executive_polish: Economist/McKinsey restraint (neutral gray background series, selective accent highlight, direct labels over legends).",
    "Return ONLY JSON: { \"scores\": { \"three_second_takeaway\": 0|1, \"zero_visual_defects\": 0|1, \"honest_scale_and_benchmark\": 0|1, \"data_fidelity\": 0|1, \"executive_polish\": 0|1 }, \"passed\": boolean, \"defects\": string[] }.",
  ].join("\n");
}
