import { mount } from "svelte";
import App from "./App.svelte";
import "./style.css";
import { installShell } from "./offline";

mount(App, { target: document.getElementById("app")! });
if (process.env.NODE_ENV === "production") {
    window.addEventListener("load", () => void installShell());
}
