"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const slash_create_1 = require("slash-create");
const prisma_1 = require("./prisma");
const redis_1 = require("./redis");
class GeneralCommand extends slash_create_1.SlashCommand {
    constructor(creator, opts) {
        super(creator, opts);
    }
    // PATCHED: every Craig slash command goes through this preRun. Defer
    // immediately so we ACK the interaction within Discord's 3s window
    // before doing any slow Prisma / Redis / REST work. Without this,
    // users always see "The application did not respond" because the
    // handlers await several network round-trips before their first
    // response, missing the 3s ACK window.
    async preRun(ctx) {
        try { await ctx.defer(); } catch (e) { /* token expired, ignore */ }
        return super.preRun ? super.preRun(ctx) : ctx;
    }
    get client() {
        return this.creator.client;
    }
    get autoRecord() {
        return this.client.modules.get('autorecord');
    }
    get recorder() {
        return this.client.modules.get('recorder');
    }
    get entitlements() {
        return this.client.modules.get('entitlements');
    }
    get sharding() {
        return this.client.modules.get('sharding');
    }
    get emojis() {
        return this.client.modules.get('slash').emojis;
    }
    get prisma() {
        return prisma_1.prisma;
    }
    get redis() {
        return redis_1.client;
    }
}
exports.default = GeneralCommand;
//# sourceMappingURL=slashCommand.js.map