'use strict';

/**
 * Example: Automation system
 *
 * Enables a couple of automations, reports their status, takes a group backup
 * and runs a command through the bot-side handler. Every automation starts OFF,
 * so this example is the explicit opt-in.
 *
 * Usage:
 *   GROUP_ID=<facebook_group_id> node examples/automation.js
 *
 * The appstate file is the same `session.json` the other examples use.
 */

const fs = require('fs');
const path = require('path');
const kaishaFca = require('../src/index');

async function main() {
  const groupID = process.env.GROUP_ID;
  const sessionPath = path.resolve(__dirname, '../session.json');
  if (!fs.existsSync(sessionPath)) {
    console.error(`session.json not found at ${sessionPath}. Run examples/login.js first.`);
    process.exit(1);
  }

  const appstate = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));

  const client = await kaishaFca.login(
    { type: 'appstate', appstate },
    {
      logLevel: 'info',
      automation: {
        // Persist settings/state next to the app; omit for in-memory only.
        storeFile: path.resolve(__dirname, '../.kaisha/automation.json'),
        // Whoever may run `kaisha automation …` / `kaisha backup gc …`.
        adminIDs: [String(currentUserID(appstate))],
        onNotification: (notification) => {
          console.log(`[${notification.level}] ${notification.automation}: ${notification.title || ''} ${notification.body || ''}`);
        },
      },
    },
  );

  await client.listen();

  // Nothing is on until we say so.
  console.log('Enabled before:', client.automation.status().enabled);

  client.automation.enable('autoread');
  client.automation.enable('automessagenotification');
  client.automation.configure('autoreply', { reply: 'Hi {name}, I will reply shortly.', cooldownMs: 10000 });

  console.log('Status:', client.automation.status());

  if (groupID) {
    const record = await client.backup.createGroupBackup(groupID);
    console.log(`Backup ${record.backupID}: ${record.memberCount} member(s), status ${record.status}`);
    console.log('Limitations:', record.limitations);
  }

  // What the bot calls when it sees a `kaisha …` message from an admin.
  const command = await client.automationCommands({
    text: 'kaisha automation list',
    senderID: String(client.session.data.userID),
  });
  console.log(command.reply);

  // `disconnect()` awaits automation shutdown, flushing state for a clean restart.
  await client.disconnect();
}

/**
 * Reads the logged-in user id out of the appstate so the example can authorise
 * itself. Never printed.
 *
 * @param {Array<{name: string, value: string}>} appstate
 * @returns {string}
 */
function currentUserID(appstate) {
  const cookie = (appstate || []).find((entry) => entry.name === 'c_user');
  return cookie ? cookie.value : '';
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
