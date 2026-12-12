const BasicControlCapability = require("../../core/capabilities/BasicControlCapability");

class WyzeBasicControlCapability extends BasicControlCapability {
    #submit;

    constructor({robot, submit}) {
        super({robot: robot});
        this.#submit = submit;
    }

    async start() {
        // Valetudo defines start as start OR resume; RobotApp also shares the wire intent.
        await this.#dispatch("start");
    }

    async pause() {
        await this.#dispatch("pause");
    }

    async stop() {
        await this.#dispatch("stop"); // End-clean, not pause or dock.
    }

    async home() {
        await this.#dispatch("home");
    }

    async #dispatch(action) {
        const receipt = await this.#submit(action);
        if (receipt?.status !== "sent-unconfirmed") {
            throw new Error("RobotApp command submission not confirmed");
        }
        // Promise<void> per upstream. A successful write has no physical outcome semantics.
    }
}

module.exports = WyzeBasicControlCapability;
