import { render } from "preact";
import { Link } from "./link/link.ts";
import { createView, loadFont } from "./term/xterm.ts";
import { App } from "./ui/App.tsx";
import { Workspace } from "./workspace.ts";
import "./theme.css";
import "./window.css";

const workspace = new Workspace();
const link = new Link(workspace.events);
workspace.follow(link);
link.start();
render(<App link={link} workspace={workspace} terminals={{ createView, loadFont }} />, document.body);
