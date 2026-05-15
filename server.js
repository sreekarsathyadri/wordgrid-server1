/**
 * WordGrid – Codenames-style multiplayer game backend
 * =====================================================
 * Drop-in server.js.  Requires:
 *   npm install express socket.io cors
 * Run:
 *   node server.js
 */

const express = require('express');
const http    = require('http');
const { Server } = require('socket.io');
const cors    = require('cors');

const app    = express();
const server = http.createServer(app);
const io     = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

app.use(cors());
app.use(express.json());
app.use(express.static('public')); // serves index.html from /public if desired

// ─── In-memory room store ──────────────────────────────────────────────────
// rooms[roomCode] = Room
const rooms = {};

// ─── Word distribution config (mirrors frontend CONFIGS) ──────────────────
const CONFIGS = {
  25: { cols: 5, red: 9, blue: 8, neutral: 7, assassin: 1 },
  16: { cols: 4, red: 6, blue: 5, neutral: 4, assassin: 1 },
};

// ─── Helpers ──────────────────────────────────────────────────────────────

/** Generate a random 6-character room code */
function makeRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } while (rooms[code]);
  return code;
}

/**
 * Assign word types to the words array.
 * Returns an array of { text, type, revealed } objects.
 */
function assignWordTypes(words, boardSize, startTeam) {
  const cfg = CONFIGS[boardSize];
  if (!cfg) throw new Error('Invalid boardSize');

  // Determine how many each team gets based on who starts
  // (starting team gets the extra word)
  let redCount, blueCount;
  if (startTeam === 'red') {
    redCount  = cfg.red;    // 9 for 5×5
    blueCount = cfg.blue;   // 8 for 5×5
  } else {
    // blue starts → blue gets the larger allocation
    redCount  = cfg.blue;   // 8 for 5×5
    blueCount = cfg.red;    // 9 for 5×5
  }

  // Build type pool
  const types = [
    ...Array(redCount).fill('red'),
    ...Array(blueCount).fill('blue'),
    ...Array(cfg.neutral).fill('neutral'),
    ...Array(cfg.assassin).fill('assassin'),
  ];

  // Shuffle types (Fisher-Yates)
  for (let i = types.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [types[i], types[j]] = [types[j], types[i]];
  }

  return words.map((text, i) => ({
    text,
    type:     types[i],
    revealed: false,
  }));
}

/** Check win conditions. Returns { winner, reason } or null. */
function checkWin(words) {
  const redLeft  = words.filter(w => w.type === 'red'  && !w.revealed).length;
  const blueLeft = words.filter(w => w.type === 'blue' && !w.revealed).length;
  if (redLeft  === 0) return { winner: 'red',  reason: 'all-revealed' };
  if (blueLeft === 0) return { winner: 'blue', reason: 'all-revealed' };
  return null;
}

/** Shallow-safe room snapshot to broadcast (no socket refs) */
function roomSnapshot(room) {
  return {
    roomCode:    room.roomCode,
    boardSize:   room.boardSize,
    players:     room.players,
    gameStarted: room.gameStarted,
    words:       room.words,
    currentTurn: room.currentTurn,
    currentClue: room.currentClue,
  };
}

// ─── Socket.IO handlers ────────────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log(`[connect] ${socket.id}`);

  // ── create-room ───────────────────────────────────────────────────────────
  socket.on('create-room', ({ username }) => {
    const roomCode = makeRoomCode();
    const player = {
      id:      socket.id,
      name:    username,
      team:    'none',
      isAdmin: true,
    };

    rooms[roomCode] = {
      roomCode,
      adminId:     socket.id,
      boardSize:   25,
      players:     [player],
      gameStarted: false,
      words:       [],
      currentTurn: 'red',
      currentClue: null,
    };

    socket.join(roomCode);
    socket.roomCode = roomCode;

    socket.emit('room-created', { roomCode });
    io.to(roomCode).emit('room-updated', roomSnapshot(rooms[roomCode]));
    console.log(`[create-room] ${username} → ${roomCode}`);
  });

  // ── join-room ─────────────────────────────────────────────────────────────
  socket.on('join-room', ({ roomCode, username }) => {
    const room = rooms[roomCode];
    if (!room) {
      socket.emit('error-msg', { message: 'Room not found. Check the code and try again.' });
      return;
    }

    // Remove any stale entry with the same name (reconnect tolerance)
    room.players = room.players.filter(p => p.id !== socket.id);

    const player = {
      id:      socket.id,
      name:    username,
      team:    'none',
      isAdmin: false,
    };
    room.players.push(player);

    socket.join(roomCode);
    socket.roomCode = roomCode;

    socket.emit('room-joined', { roomCode });
    io.to(roomCode).emit('room-updated', roomSnapshot(room));

    // If game already in progress, send current state immediately
    if (room.gameStarted) {
      socket.emit('game-started', roomSnapshot(room));
    }

    console.log(`[join-room] ${username} → ${roomCode}`);
  });

  // ── select-team ───────────────────────────────────────────────────────────
  socket.on('select-team', ({ team }) => {
    const room = rooms[socket.roomCode];
    if (!room) return;
    const player = room.players.find(p => p.id === socket.id);
    if (player) player.team = team;
    io.to(room.roomCode).emit('room-updated', roomSnapshot(room));
  });

  // ── set-board-size ────────────────────────────────────────────────────────
  socket.on('set-board-size', ({ boardSize }) => {
    const room = rooms[socket.roomCode];
    if (!room || room.adminId !== socket.id) return;
    if (CONFIGS[boardSize]) {
      room.boardSize = boardSize;
      io.to(room.roomCode).emit('room-updated', roomSnapshot(room));
    }
  });

  // ── start-game ────────────────────────────────────────────────────────────
  socket.on('start-game', ({ words, startTeam, boardSize }) => {
    const room = rooms[socket.roomCode];
    if (!room) {
      socket.emit('error-msg', { message: 'Room not found.' });
      return;
    }
    if (room.adminId !== socket.id) {
      socket.emit('error-msg', { message: 'Only the host can start the game.' });
      return;
    }

    const size = boardSize || room.boardSize || 25;
    const cfg  = CONFIGS[size];
    if (!cfg) {
      socket.emit('error-msg', { message: 'Invalid board size.' });
      return;
    }
    if (!words || words.length < size) {
      socket.emit('error-msg', { message: `Please enter all ${size} words.` });
      return;
    }

    // Resolve starting team
    let actualStart = startTeam;
    if (!actualStart || actualStart === 'random') {
      actualStart = Math.random() < 0.5 ? 'red' : 'blue';
    }

    // Build board
    const assignedWords = assignWordTypes(words.slice(0, size), size, actualStart);

    room.boardSize   = size;
    room.words       = assignedWords;
    room.currentTurn = actualStart;
    room.currentClue = null;
    room.gameStarted = true;

    console.log(`[start-game] ${room.roomCode} — ${size} words, ${actualStart} starts`);
    io.to(room.roomCode).emit('game-started', roomSnapshot(room));
  });

  // ── reveal-word ───────────────────────────────────────────────────────────
  socket.on('reveal-word', ({ index }) => {
    const room = rooms[socket.roomCode];
    if (!room || !room.gameStarted) return;

    const word = room.words[index];
    if (!word || word.revealed) return; // already revealed or invalid

    word.revealed = true;

    const revealingTeam = room.currentTurn;
    const logEntry = {
      text: word.text,
      type: word.type,
      team: revealingTeam,
    };

    // ── Assassin: immediate game over ──────────────────────────────────────
    if (word.type === 'assassin') {
      const winner = revealingTeam === 'red' ? 'blue' : 'red';
      room.gameStarted = false;
      io.to(room.roomCode).emit('game-over', {
        winner,
        reason:   'assassin',
        words:    room.words,
        logEntry,
      });
      return;
    }

    // ── Check if a team completed their set ───────────────────────────────
    const winResult = checkWin(room.words);
    if (winResult) {
      room.gameStarted = false;
      io.to(room.roomCode).emit('game-over', {
        winner:   winResult.winner,
        reason:   winResult.reason,
        words:    room.words,
        logEntry,
      });
      return;
    }

    // ── Determine turn switching ───────────────────────────────────────────
    // Turn switches when:
    //   • revealed word belongs to the OTHER team
    //   • revealed word is neutral
    // Turn stays when:
    //   • revealed word matches current team's colour
    let turnSwitched = false;
    if (word.type !== revealingTeam) {
      room.currentTurn = revealingTeam === 'red' ? 'blue' : 'red';
      room.currentClue = null;
      turnSwitched = true;
    }

    io.to(room.roomCode).emit('word-revealed', {
      words:        room.words,
      currentTurn:  room.currentTurn,
      currentClue:  room.currentClue,
      turnSwitched,
      logEntry,
    });
  });

  // ── give-clue ─────────────────────────────────────────────────────────────
  socket.on('give-clue', ({ word, number }) => {
    const room = rooms[socket.roomCode];
    if (!room || !room.gameStarted) return;
    if (room.adminId !== socket.id) return; // only admin/spymaster gives clues

    if (!word || !word.trim()) {
      socket.emit('error-msg', { message: 'Clue word cannot be empty.' });
      return;
    }
    const num = parseInt(number);
    if (!num || num < 1 || num > 9) {
      socket.emit('error-msg', { message: 'Clue number must be 1–9.' });
      return;
    }

    room.currentClue = { word: word.trim(), number: num };
    io.to(room.roomCode).emit('clue-given', { clue: room.currentClue });
    console.log(`[give-clue] ${room.roomCode}: "${word}" ${num}`);
  });

  // ── end-turn ──────────────────────────────────────────────────────────────
  socket.on('end-turn', () => {
    const room = rooms[socket.roomCode];
    if (!room || !room.gameStarted) return;

    const prev       = room.currentTurn;
    room.currentTurn = prev === 'red' ? 'blue' : 'red';
    room.currentClue = null;

    const logEntry = {
      text: `${prev.charAt(0).toUpperCase() + prev.slice(1)} ended their turn`,
      team: prev,
    };

    io.to(room.roomCode).emit('turn-switched', {
      currentTurn: room.currentTurn,
      logEntry,
    });
    console.log(`[end-turn] ${room.roomCode}: ${prev} → ${room.currentTurn}`);
  });

  // ── play-again ────────────────────────────────────────────────────────────
  socket.on('play-again', () => {
    const room = rooms[socket.roomCode];
    if (!room || room.adminId !== socket.id) return;

    // Reset game state, keep players and room code
    room.gameStarted = false;
    room.words       = [];
    room.currentTurn = 'red';
    room.currentClue = null;

    io.to(room.roomCode).emit('room-updated', roomSnapshot(room));
    console.log(`[play-again] ${room.roomCode}`);
  });

  // ── disconnect ────────────────────────────────────────────────────────────
  socket.on('disconnect', () => {
    const roomCode = socket.roomCode;
    const room     = rooms[roomCode];
    if (!room) return;

    room.players = room.players.filter(p => p.id !== socket.id);

    if (room.players.length === 0) {
      // Empty room — clean up
      delete rooms[roomCode];
      console.log(`[disconnect] Room ${roomCode} deleted (empty)`);
      return;
    }

    // If admin left, promote the next player
    if (room.adminId === socket.id) {
      const newAdmin   = room.players[0];
      newAdmin.isAdmin = true;
      room.adminId     = newAdmin.id;
      console.log(`[disconnect] Admin left ${roomCode}; promoted ${newAdmin.name}`);
    }

    io.to(roomCode).emit('room-updated', roomSnapshot(room));
    console.log(`[disconnect] ${socket.id} left ${roomCode}`);
  });
});

// ─── Start server ──────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`WordGrid server running on http://localhost:${PORT}`);
});
