import { mount } from "svelte";
import App from "./App.svelte";
import "./style.css";

mount(App, { target: document.getElementById("app")! });
if (process.env.NODE_ENV === "production" && "serviceWorker" in navigator) {
    window.addEventListener("load", () => {
        void navigator.serviceWorker.register("./sw.js").catch(() => {
            window.dispatchEvent(new Event("offline-shell-unavailable"));
        });
    });
}
