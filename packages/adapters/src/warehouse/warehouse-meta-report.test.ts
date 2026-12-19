import { describe, expect, it } from "vitest";
import { extractMetaCreativeSnapshot } from "./warehouse-meta-report.js";

describe("extractMetaCreativeSnapshot", () => {
  it("extracts destination linkUrl, title, body, and CTA from nested object_story_spec.link_data", () => {
    const snap = extractMetaCreativeSnapshot({
      ad_id: "ad_1",
      creative: {
        id: "cr_1",
        object_story_spec: {
          page_id: "pg_1",
          link_data: {
            link: "https://example.test/quiz/diagnostics?utm_source=meta",
            name: "Take the 2-Minute Lab Quiz",
            message: "Discover 100+ biomarkers from one blood draw.",
            call_to_action: { type: "LEARN_MORE" },
          },
        },
      },
    });
    expect(snap).toMatchObject({
      creativeId: "cr_1",
      linkUrl: "https://example.test/quiz/diagnostics?utm_source=meta",
      creativeTitle: "Take the 2-Minute Lab Quiz",
      creativeBody: "Discover 100+ biomarkers from one blood draw.",
      creativeCta: "LEARN_MORE",
      publisherId: "pg_1",
    });
  });

  it("extracts destination linkUrl from video_data CTA and asset_feed_spec dynamic creatives", () => {
    const videoSnap = extractMetaCreativeSnapshot({
      ad_id: "ad_2",
      creative: {
        object_story_spec: {
          video_data: {
            title: "Why standard labs miss early signals",
            message: "Doctor breaks down comprehensive panels.",
            call_to_action: {
              type: "SHOP_NOW",
              value: { link: "https://example.test/editorial/lab-guide" },
            },
          },
        },
      },
    });
    expect(videoSnap.linkUrl).toBe("https://example.test/editorial/lab-guide");
    expect(videoSnap.creativeTitle).toBe("Why standard labs miss early signals");
    expect(videoSnap.creativeCta).toBe("SHOP_NOW");

    const dynamicSnap = extractMetaCreativeSnapshot({
      ad_id: "ad_3",
      creative: {
        asset_feed_spec: {
          titles: [{ text: "Compare 100+ Biomarkers" }],
          bodies: [{ text: "Annual membership for $199." }],
          link_urls: [{ website_url: "https://example.test/compare/panels" }],
          call_to_action_types: ["SIGN_UP"],
        },
      },
    });
    expect(dynamicSnap.linkUrl).toBe("https://example.test/compare/panels");
    expect(dynamicSnap.creativeTitle).toBe("Compare 100+ Biomarkers");
    expect(dynamicSnap.creativeBody).toBe("Annual membership for $199.");
    expect(dynamicSnap.creativeCta).toBe("SIGN_UP");
  });
});
