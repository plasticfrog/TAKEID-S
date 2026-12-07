const express = require('express');
const app = express();
const port = process.env.PORT || 3000;

// Static files only. All ESPN fetching and Take ID logic runs in the browser
// (public/engine.js): ESPN blocks requests from this server's IP, but its API
// allows cross-origin reads and viewers' browsers aren't blocked.
app.use(express.static('public'));

app.listen(port, () => {
    console.log(`Server running on port ${port}`);
});
