import { definePlugin } from "@huntian/plugin-sdk";

export default definePlugin({
  activate(context) {
    context.logger.info("Hello Huntian example activated", {
      pluginId: context.pluginId,
    });
    context.subscriptions.add(context.commands.registerCommand(
      "com.huntian.hello.sayHello",
      async () => {
        const greeting = await context.settings.get<string>("com.huntian.hello.greeting");
        context.logger.info(greeting ?? "Hello from Huntian");
        return { greeting: greeting ?? "Hello from Huntian" };
      },
    ));
    context.subscriptions.add(context.providers.register(
      "com.huntian.hello.completion",
      "terminal.completion",
      ({ payload }) => {
        const { input } = payload;
        return input && "huntian-hello".startsWith(input)
          ? { items: [{ text: "huntian-hello", score: 5_000 }] }
          : { items: [] };
      },
    ));
    context.subscriptions.add(context.providers.register(
      "com.huntian.hello.decoration",
      "terminal.decoration",
      () => ({
        rules: [{
          id: "greeting",
          label: "Huntian greeting",
          patterns: ["\\bHello from Huntian\\b"],
          color: "#34D399",
        }],
      }),
    ));
    context.subscriptions.add(context.providers.register(
      "com.huntian.hello.theme",
      "terminal.theme",
      () => ({ colors: { cursor: "#34D399" } }),
    ));
  },
});
