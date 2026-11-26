import { definePlugin } from "@huntian/plugin-sdk";

export default definePlugin({
  activate(context) {
    context.subscriptions.add(context.commands.registerCommand(
      "com.huntian.starter.greet",
      async () => {
        const greeting = await context.settings.get<string>("com.huntian.starter.greeting") ?? "Hello, synthetic world!";
        context.views.postMessage("com.huntian.starter.panel", { greeting });
        return { greeting };
      },
    ));
  },
});
