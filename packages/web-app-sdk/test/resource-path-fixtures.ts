export const resourcePaths = [
  ["issue #37.md", "issue%20%2337.md?rev=1"],
  ["100% complete.txt", "100%25%20complete.txt"],
  ["C#/%20literal.txt", "C%23/%2520literal.txt?dl=1&k=a%23b"],
  ["a%20b.txt", "a%2520b.txt"],
  ["a b.txt", "a%20b.txt"],
  ["a%.txt", "a%25.txt"],
  ["dir/%2F.txt", "dir/%252F.txt"],
  ["dir/%2e%2e/ok.txt", "dir/%252e%252e/ok.txt"],
] as const;

export const invalidPathSuffixes = [
  "issue #37.md",
  "a#",
  "a?v=1#frag",
  "a%.txt",
  "%ZZ",
  "%2",
  "%E0%A4%A",
  "%E0%A4",
  "%FF",
  ".",
  "..",
  "%2e/x",
  "%2e%2e/x",
  "%2e%2e/1234567890secret",
  "../1234567890secret",
  "..%2fx",
  "a%2Fb",
  "a%2fb",
  "a%5Cb",
  "a%5cb",
  "",
  "a//b",
  "//a",
  "a/",
  "a\nb",
  "a\x7fb",
  "a%00b",
  "a/%00/b",
  "a%1fb",
  "a%7fb",
  "a\\b",
];

export const maxDownloadPath = `/resources/${"a".repeat(2048 - "/resources/".length)}`;
export const invalidDownloadPaths = [
  ...invalidPathSuffixes.map((suffix) => `/resources/${suffix}`),
  "/resources/?rev=1",
  "/resources/a?v=a\\b",
  "/resources/a?v=a\nb",
  "/frame/index.html",
  "https://evil.example/resources/a",
  `${maxDownloadPath}a`,
];

export const validDownloadPaths = [
  ...resourcePaths.map(([, suffix]) => `/resources/${suffix}`),
  maxDownloadPath,
];
