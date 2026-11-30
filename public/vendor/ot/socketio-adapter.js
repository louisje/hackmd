/*global ot */

ot.SocketIOAdapter = (function () {
    'use strict';

    function SocketIOAdapter(socket, durable) {
        this.socket = socket;
        this.durable = durable;

        var self = this;
        socket.on('client_left', function (clientId) {
            self.trigger('client_left', clientId);
        });
        socket.on('set_name', function (clientId, name) {
            self.trigger('set_name', clientId, name);
        });
        socket.on('set_color', function (clientId, color) {
            self.trigger('set_color', clientId, color);
        });
        socket.on('ack', function (revision) {
            if (!self.durable) self.trigger('ack', revision);
        });
        socket.on('operation_receipt', function (receipt) {
            if (!self.durable) return;
            try {
                self.durable.acknowledge(receipt);
                self.trigger('ack', receipt.revision);
            } catch (err) {
                self.trigger('durable_conflict', err);
            }
        });
        socket.on('operation', function (clientId, revision, operation, selection) {
            self.trigger('operation', revision, operation);
            self.trigger('selection', clientId, selection);
        });
        socket.on('operations', function (head, operations) {
            self.trigger('operations', head, operations);
        });
        socket.on('selection', function (clientId, selection) {
            self.trigger('selection', clientId, selection);
        });
        socket.on('reconnect', function () {
            // Durable clients wait for the authoritative doc before replay.
            if (!self.durable) self.trigger('reconnect');
        });
    }

    SocketIOAdapter.prototype.sendOperation = function (revision, operation, selection) {
        if (!this.durable) {
            this.socket.emit('operation', revision, operation, selection);
            return;
        }
        var request = this.durable.pending ? this.durable.retry() : this.durable.begin(this.generation, revision, operation);
        this.socket.emit('operation', request.baseRevision, request.operation, selection, request.operationId, request.generation);
    };

    SocketIOAdapter.prototype.lookupPendingReceipt = function (respond) {
        if (!this.durable || !this.durable.pending) throw new Error('no pending receipt to reconcile');
        this.socket.emit('reconcile_operation', this.durable.retry(), respond);
    };

    SocketIOAdapter.prototype.setGeneration = function (generation) {
        if (this.durable && this.durable.pending && this.durable.pending.generation !== generation) {
            this.trigger('durable_conflict', new Error('generation changed with outstanding operation'));
            return false;
        }
        this.generation = generation;
        return true;
    };

    SocketIOAdapter.prototype.sendSelection = function (selection) {
        this.socket.emit('selection', selection);
    };

    SocketIOAdapter.prototype.getOperations = function (base, head) {
        this.socket.emit('get_operations', base, head);
    };

    SocketIOAdapter.prototype.registerCallbacks = function (cb) {
        this.callbacks = cb;
    };

    SocketIOAdapter.prototype.trigger = function (event) {
        var args = Array.prototype.slice.call(arguments, 1);
        var action = this.callbacks && this.callbacks[event];
        if (action) {
            action.apply(this, args);
        }
    };

    return SocketIOAdapter;

}());