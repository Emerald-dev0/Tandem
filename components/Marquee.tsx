import { Icon } from "./Icon";

const ROW_A = [
  { icon: "foldergit", cmd: "list my repos" },
  { icon: "rocket", cmd: "deploy my-app to vercel" },
  { icon: "alert", cmd: "search for auth bug" },
  { icon: "sun", cmd: "run the morning workflow" },
  { icon: "cancel", cmd: "cancel deployment dpl_8f2" },
  { icon: "globe", cmd: "list my projects" },
] as const;
const ROW_B = [
  { icon: "star", cmd: "star octo/calder-api" },
  { icon: "flash", cmd: "run the diagnose workflow" },
  { icon: "eye", cmd: "watch octo/portfolio" },
  { icon: "cmd", cmd: "show recent activity" },
  { icon: "gitbranch", cmd: "show commits for octo/blog" },
  { icon: "activity", cmd: "deployment status" },
] as const;

function Track({ items }: { items: readonly { icon: Parameters<typeof Icon>[0]["name"]; cmd: string }[] }) {
  const loop = [...items, ...items];
  return (
    <div className="mq-track">
      {loop.map((it, i) => (
        <span className="mq-item" key={i} aria-hidden={i >= items.length ? true : undefined}>
          <Icon name={it.icon} />
          <span className="p">&gt;</span> {it.cmd}
        </span>
      ))}
    </div>
  );
}

export function Marquee() {
  return (
    <div className="marquee-sec">
      <div className="marquee">
        <Track items={ROW_A} />
      </div>
      <div className="marquee rev">
        <Track items={ROW_B} />
      </div>
    </div>
  );
}
