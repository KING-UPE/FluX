/** Where the app is published. Every canonical, share and sitemap URL uses this. */
export const SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL || "https://flux.upendradasanayaka.com").replace(/\/+$/, "");

/** The author's own site, which the footer and the structured data point to. */
export const AUTHOR_URL = "https://upendradasanayaka.com";

export const SITE_NAME = "Flux by King UPE";

export const SOCIAL_LINKS = {
  github: "https://github.com/KING-UPE",
  linkedin: "https://www.linkedin.com/in/upendra-dasanayaka/",
  youtube: "https://www.youtube.com/@upendra_dasanayaka",
  facebook: "https://web.facebook.com/UpendraDasanayak/",
  instagram: "https://www.instagram.com/upendra_dasanayaka/",
  x: "https://x.com/Upe_Dasanayaka",
};
