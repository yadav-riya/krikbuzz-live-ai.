'use strict';

// A local stand-in for an OpenAI-compatible endpoint. The replies depend on the request, so
// tests can exercise valid routes, bad output, errors and slow responses.

const http = require('node:http');

function startStub() {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', async () => {
      const j = JSON.parse(body);
      const system = j.messages[0].content;
      const user = j.messages[1].content;
      // Router requests carry JSON; match on the question only, not on the player list.
      let question = user;
      try {
        question = JSON.parse(user).question ?? user;
      } catch {
        /* moderation requests send plain text */
      }
      calls.push({ system, user });
      const reply = content => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content } } ] }));
      };
      if (user.includes('boom')) {
        res.writeHead(500);
        return res.end('{}');
      }
      if (user.includes('slow')) await new Promise(r => setTimeout(r, 1000));
      if (system.includes('moderate')) return reply(user.includes('stubblock') ? 'BLOCK' : 'ALLOW');
      if (system.includes('single short cricket commentary line')) {
        const ball = JSON.parse(user);
        if (ball.wicket) return reply(`${ball.batter} is out to ${ball.bowler}.`);
        if (ball.extraType === 'wide') return reply(`${ball.bowler} sends down a wide.`);
        if (ball.batterRuns === 4) return reply(`${ball.batter} finds the boundary off ${ball.bowler}.`);
        return reply(`${ball.batter} plays the delivery from ${ball.bowler}.`);
      }
      if (question.includes('garbage')) return reply('The answer is 99 runs.');
      let route = { tool: 'refuse' };
      if (question.includes('kohli')) route = { tool: 'batter', name: 'Virat Kohli', aspect: 'runs' };
      else if (question.includes('bumrah')) route = { tool: 'bowler', name: 'Jasprit Bumrah', aspect: 'wickets' };
      else if (question.includes('hack')) route = { tool: 'batter', name: 'Nobody Here', aspect: 'runs' };
      reply(JSON.stringify(route));
    });
  });
  return new Promise(resolve =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        url: `http://127.0.0.1:${server.address().port}/v1`,
        calls,
        close: () => new Promise(r => server.close(r)),
      })
    )
  );
}

module.exports = { startStub };
