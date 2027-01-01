import { render } from "preact";
import { Link } from "./link/link.ts";
import { Sessions } from "./sessions.ts";
import { createView, loadFont } from "./term/xterm.ts";
import { App } from "./ui/App.tsx";
import "./theme.css";
import "./window.css";

const sessions = new Sessions();
const link = new Link(sessions.events);
sessions.follow(link);
link.start();
render(<App link={link} sessions={sessions} terminals={{ createView, loadFont }} />, document.body);
