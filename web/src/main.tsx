import { render } from "preact";
import { Link } from "./link/link.ts";
import { App } from "./ui/App.tsx";
import "./theme.css";

const link = new Link();
link.start();
render(<App link={link} />, document.body);
