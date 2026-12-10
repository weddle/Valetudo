const dreame = require("./dreame");
const midea = require("./midea");
const mock = require("./mock");
const roborock = require("./roborock");
const viomi = require("./viomi");
const wyze = require("./wyze");

module.exports = Object.assign({},
    roborock,
    viomi,
    dreame,
    midea,
    wyze,
    mock
);
