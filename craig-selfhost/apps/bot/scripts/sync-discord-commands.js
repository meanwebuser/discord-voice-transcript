#!/usr/bin/env node
const path = require('node:path');
const { SlashCreator } = require('slash-create');
const { configureGlobalProxy } = require('../dist/networkProxy.js');

async function main() {
  const token = process.env.DISCORD_BOT_TOKEN || process.env.DISCORD_TOKEN;
  const applicationID = process.env.DISCORD_APP_ID || process.env.DISCORD_CLIENT_ID;
  const guildID =
    process.env.DEVELOPMENT_GUILD_ID ||
    process.env.DISCORD_INVITE_GUILD_ID ||
    (process.env.DISCORD_GUILD_IDS || '').split(',')[0];

  if (!token || !applicationID || !guildID) {
    throw new Error('Missing Discord token, application ID, or target guild ID');
  }

  configureGlobalProxy({
    proxyUrl: process.env.DISCORD_PROXY_URL || process.env.HTTPS_PROXY || process.env.HTTP_PROXY
  });

  const creator = new SlashCreator({ applicationID, token });
  creator.on('warn', (message) => console.warn(message));
  creator.on('error', (error) => console.error(error));
  await creator.registerCommandsIn(path.join(__dirname, '../dist/commands'));
  for (const [, command] of creator.commands) command.guildIDs = [guildID];
  await creator.syncCommandsIn(guildID, true);
  console.log(`Synced ${creator.commands.size} commands to guild ${guildID}`);
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exit(1);
});
