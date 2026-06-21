import { loadConfig } from "./config.js";
import { BotController } from "./bot-controller.js";
import { startDashboardServer } from "./dashboard/server.js";
import { dashboardState } from "./dashboard/state.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const controller = new BotController(config);

  if (config.dashboardEnabled) {
    try {
      const handle = await startDashboardServer(config.dashboardPort, controller);
      dashboardState.log("success", "Dashboard live", {
        url: `http://localhost:${handle.port}`,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      dashboardState.log("warn", "Dashboard failed to start", { error: message });
    }
  }

  if (config.autostart) {
    await controller.start();
  } else {
    dashboardState.log("info", "Autostart disabled — press Start in the dashboard");
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
