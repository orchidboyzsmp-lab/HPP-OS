// City Drive online: shares car positions, soccer ball and voice-chat setup between logged-in players.
const rooms = new Map(); // socket id -> room
module.exports = (socket, io) => {
  const room = () => rooms.get(socket.id);
  const leave = () => { const r = room(); if (!r) return; rooms.delete(socket.id); socket.leave(r); socket.to(r).emit('dr_gone', socket.id); };
  socket.on('dr_join', (mode, ack) => {
    if (!socket.data.me || typeof ack !== 'function') return;
    leave();
    const r = mode === 'soccer' ? 'dr_soccer' : 'dr_city', ids = [...rooms].filter(e => e[1] === r).map(e => e[0]);
    if (ids.length >= 8) return ack({ full: true });
    rooms.set(socket.id, r); socket.join(r); ack({ id: socket.id, ids });
  });
  socket.on('dr_state', s => { const r = room(); if (r && Array.isArray(s)) socket.volatile.to(r).emit('dr_state', { id: socket.id, name: socket.data.me, s: s.slice(0, 8).map(Number) }); });
  socket.on('dr_horn', () => { const r = room(); if (r) socket.to(r).emit('dr_horn', socket.id); });
  socket.on('dr_rtc', d => { if (d && room() && rooms.get(d.to) === room()) io.to(d.to).emit('dr_rtc', { from: socket.id, data: d.data }); });
  socket.on('dr_leave', leave);
  socket.on('disconnect', leave);
};
