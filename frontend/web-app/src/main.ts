import "./theme";
import { mount } from "svelte";
import App from "./App.svelte";
import "./style.css";
import { installShell } from "./offline";

const target = document.getElementById("app");
if (!target) {
    throw Error("Missing application mount point");
}

mount(App, { target });

if (process.env.NODE_ENV === "production") {
    window.addEventListener("load", () => void installShell());
}
