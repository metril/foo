// The generic icons: shape says what a session runs. No program's own logo.

const PATHS = {
  server: "M3 2.5h10v4.5H3zM3 9h10v4.5H3zM5.5 4.75h.01M5.5 11.25h.01M8 4.75h3M8 11.25h3",
  plus: "M8 3v10M3 8h10",
  shell: "M2.5 3h11v10h-11zM5 6l2 2-2 2M8.5 10.3h2.5",
  agent: "M8 2l1.5 4.5L14 8l-4.5 1.5L8 14l-1.5-4.5L2 8l4.5-1.5z",
  editor: "M3 13l.7-3L10.8 2.9l2.3 2.3L6 12.3zM9.3 4.4l2.3 2.3",
  database:
    "M3.5 4.2c0-1 2-1.7 4.5-1.7s4.5.7 4.5 1.7v7.6c0 1-2 1.7-4.5 1.7s-4.5-.7-4.5-1.7zM3.5 4.2c0 1 2 1.7 4.5 1.7s4.5-.7 4.5-1.7M3.5 8c0 1 2 1.7 4.5 1.7s4.5-.7 4.5-1.7",
  monitor: "M2 8.5h2.7l2-5 3 9 2-4H14",
  script: "M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5M9 3L7 13",
  service: "M5 3.5v9l7.5-4.5z",
  log: "M4 2.5h8v11H4zM6 5.5h4M6 8h4M6 10.5h2.5",
  deploy: "M8 10.5v-8M4.8 5.5L8 2.5l3.2 3M3 10v3.5h10V10",
};

export type IconName = keyof typeof PATHS;

export function Icon({ name }: { name: IconName }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" data-icon={name}>
      <path d={PATHS[name]} />
    </svg>
  );
}

const PROGRAMS: Partial<Record<IconName, string>> = {
  agent: "claude codex aider gemini opencode",
  editor: "vi vim nvim nano emacs hx helix micro",
  database: "psql mysql mariadb sqlite3 redis-cli mongosh",
  monitor: "htop top btop atop iotop",
  script: "python python3 node ruby deno bun perl",
  service: "nginx caddy httpd",
  log: "journalctl tail less",
  deploy: "terraform kubectl ansible-playbook",
};
const KINDS = new Map(
  Object.entries(PROGRAMS).flatMap(([kind, programs]) => programs.split(" ").map((p) => [p, kind as IconName])),
);

/** From the program's name, as far as the pane's name or title tells it. */
export function programIcon(name: string, title: string): IconName {
  const words = title.split(" ");
  // Programs put their name first, or last as vim does.
  for (const word of [name, words[0]!, words.at(-1)!]) {
    const kind = KINDS.get(word.slice(word.lastIndexOf("/") + 1).toLowerCase());
    if (kind) return kind;
  }
  return "shell";
}
