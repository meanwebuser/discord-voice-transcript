"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.client = exports.CraigBot = exports.PRODUCTION = void 0;
exports.connect = connect;
exports.disconnect = disconnect;
const config_1 = __importDefault(require("config"));
const dexare_1 = require("dexare");
const util_1 = require("dexare/lib/util");
const node_path_1 = __importDefault(require("node:path"));
const i18n_1 = require("./i18n");
const influx_1 = require("./influx");
const autorecord_1 = __importDefault(require("./modules/autorecord"));
const cache_1 = __importDefault(require("./modules/cache"));
const entitlements_1 = __importDefault(require("./modules/entitlements"));
const logger_1 = __importDefault(require("./modules/logger"));
const metrics_1 = __importDefault(require("./modules/metrics"));
const recorder_1 = __importDefault(require("./modules/recorder"));
const sharding_1 = __importDefault(require("./modules/sharding"));
const slash_1 = __importDefault(require("./modules/slash"));
const upload_1 = __importDefault(require("./modules/upload"));
const prisma_1 = require("./prisma");
const redis_1 = require("./redis");
const sentry_1 = require("./sentry");
const util_2 = require("./util");
const erisProxy_1 = require("./erisProxy");
exports.PRODUCTION = process.env.NODE_ENV === 'production';
class CraigBot extends dexare_1.DexareClient {
    constructor(config) {
        super(config);
    }
    get shard() {
        if (!this._shard)
            this._shard = this.bot.shards.values().next().value;
        return this._shard;
    }
    get prisma() {
        return prisma_1.prisma;
    }
    get version() {
        return util_2.version;
    }
}
exports.CraigBot = CraigBot;
const dexareConfig = Object.assign({}, config_1.default.get('dexare'));
dexareConfig.erisOptions = (0, erisProxy_1.applyErisProxy)(Object.assign({}, dexareConfig.erisOptions, {
    gateway: Object.assign({}, dexareConfig.erisOptions?.gateway ?? {}, {
        ...(process.env.SHARD_ID !== undefined && process.env.SHARD_COUNT !== undefined
            ? {
                firstShardID: parseInt(process.env.SHARD_ID, 10),
                lastShardID: parseInt(process.env.SHARD_ID, 10),
                maxShards: parseInt(process.env.SHARD_COUNT, 10)
            }
            : {}),
        intents: ['guilds', 'guildMessages', 'guildVoiceStates']
    })
}), (0, erisProxy_1.resolveDiscordProxy)());
exports.client = new CraigBot(dexareConfig);
process.once('SIGINT', async () => {
    exports.client.emit('logger', 'warn', 'sys', ['Caught SIGINT']);
    await exports.client.disconnect();
    process.exit(0);
});
process.once('beforeExit', async () => {
    exports.client.emit('logger', 'warn', 'sys', ['Exiting....']);
    await exports.client.disconnect();
    process.exit(0);
});
process.on('unhandledRejection', (r) => {
    exports.client.emit('logger', 'error', 'sys', ['Unhandled rejection:', r]);
});
process.on('uncaughtException', (e) => {
    exports.client.emit('logger', 'error', 'sys', ['Uncaught exception:', e, ...('errors' in e ? e.errors : [])]);
});
async function connect() {
    exports.client.loadModules(logger_1.default, slash_1.default, sharding_1.default, recorder_1.default, autorecord_1.default, metrics_1.default, upload_1.default, entitlements_1.default, cache_1.default);
    exports.client.commands.registerDefaults(['eval', 'ping', 'kill', 'exec', 'load', 'unload', 'reload']);
    await (0, i18n_1.init)();
    await (0, util_1.iterateFolder)(node_path_1.default.join(__dirname, config_1.default.get('commandsPath')), async (file) => exports.client.commands.register(require(file)));
    await redis_1.client.connect();
    await exports.client.connect();
    await prisma_1.prisma.$connect();
    influx_1.cron.start();
    exports.client.bot.editStatus('online', exports.client.config.status);
    let botName = 'Craig';
    if (process.env.pm_pid_path && process.env.pm_id) {
        try {
            const pm2Name = process.env.pm_pid_path
                .split('\\')
                .reverse()[0]
                .split('/')
                .reverse()[0]
                .slice(0, -`-${process.env.pm_id}.pid`.length)
                .split('-')
                .join(' ');
            botName = `${pm2Name} [${process.env.pm_id}]`;
        }
        catch (e) { }
    }
    process.title = `${botName} - ${process.env.SHARD_ID ? `Shard #${process.env.SHARD_ID} (of ${process.env.SHARD_COUNT})` : `${exports.client.bot.shards.size} shard(s)`}`;
}
async function disconnect() {
    await exports.client.disconnect();
    await (0, sentry_1.close)();
    await prisma_1.prisma.$disconnect();
    redis_1.client.disconnect();
}
//# sourceMappingURL=bot.js.map
