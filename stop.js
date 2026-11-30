// npm run stop: stops DDBD, PostgreSQL and MongoDB if they were left running (for example after the screen
// was closed with kill -9).
require("./lib/procs")
    .stopAll()
    .then(() => console.log("DDBD, PostgreSQL and MongoDB are stopped."));
