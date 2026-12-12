const sqlite3 = require('sqlite3').verbose();
const path = require('path');

class Database {
    constructor() {
        this.db = new sqlite3.Database(path.join(__dirname, 'vibelo.db'), error => {
            if (error) {
                console.error('資料庫連接失敗:', error.message);
                return;
            }
            console.log('✅ 成功連接到 SQLite 資料庫');
            this.createTables();
        });
    }

    createTables() {
        this.db.serialize(() => {
            this.db.run('DROP TABLE IF EXISTS sessions');
            this.db.run('DROP TABLE IF EXISTS streams');
            this.db.run('DROP TABLE IF EXISTS users');
            this.db.run(`
                CREATE TABLE IF NOT EXISTS chat_messages (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    stream_id INTEGER,
                    username VARCHAR(100) NOT NULL,
                    role VARCHAR(20) DEFAULT 'viewer',
                    content TEXT NOT NULL,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    temp_id VARCHAR(40),
                    ip_address VARCHAR(45),
                    user_agent TEXT
                )
            `, error => {
                if (error) {
                    console.error('建立聊天資料表失敗:', error);
                }
            });
            this.db.run(`
                CREATE TABLE IF NOT EXISTS viewer_wallets (
                    viewer_id VARCHAR(128) PRIMARY KEY,
                    balance INTEGER NOT NULL DEFAULT 0,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `, error => {
                if (error) {
                    console.error('建立觀眾餘額資料表失敗:', error);
                }
            });
            this.db.run(`
                CREATE TABLE IF NOT EXISTS gift_transactions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    viewer_id VARCHAR(128) NOT NULL,
                    broadcaster_id VARCHAR(128) NOT NULL,
                    gift_type VARCHAR(32) NOT NULL,
                    cost INTEGER NOT NULL,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `, error => {
                if (error) {
                    console.error('建立禮物紀錄資料表失敗:', error);
                }
            });
        });
    }

    saveChatMessage({ streamId = null, username, role = 'viewer', content, tempId = null, ipAddress = null, userAgent = null }) {
        return new Promise((resolve, reject) => {
            this.db.run(
                'INSERT INTO chat_messages (stream_id, username, role, content, temp_id, ip_address, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [streamId, username, role, content, tempId, ipAddress, userAgent],
                function(error) {
                    if (error) {
                        reject(error);
                        return;
                    }
                    resolve({ id: this.lastID });
                }
            );
        });
    }

    getRecentChatMessages(limit = 50) {
        return new Promise((resolve, reject) => {
            this.db.all(
                'SELECT id, username, role, content, temp_id AS tempId, datetime(created_at) AS createdAt FROM chat_messages ORDER BY id DESC LIMIT ?',
                [limit],
                (error, rows) => {
                    if (error) {
                        reject(error);
                        return;
                    }
                    resolve(rows.reverse());
                }
            );
        });
    }

    getWalletBalance(viewerId) {
        return new Promise((resolve, reject) => {
            this.db.get(
                'SELECT balance FROM viewer_wallets WHERE viewer_id = ?',
                [viewerId],
                (error, row) => {
                    if (error) {
                        reject(error);
                        return;
                    }
                    resolve(row ? row.balance : 0);
                }
            );
        });
    }

    addWalletBalance(viewerId, amount) {
        return new Promise((resolve, reject) => {
            if (!Number.isInteger(amount) || amount <= 0) {
                reject(new Error('儲值金額必須為正整數'));
                return;
            }
            this.db.run(`
                INSERT INTO viewer_wallets (viewer_id, balance)
                VALUES (?, ?)
                ON CONFLICT(viewer_id) DO UPDATE SET
                    balance = balance + excluded.balance,
                    updated_at = CURRENT_TIMESTAMP
            `, [viewerId, amount], function(error) {
                if (error) {
                    reject(error);
                    return;
                }
                resolve();
            });
        });
    }

    spendWalletBalance(viewerId, amount, broadcasterId, giftType) {
        return new Promise((resolve, reject) => {
            if (!Number.isInteger(amount) || amount <= 0) {
                reject(new Error('禮物金額必須為正整數'));
                return;
            }

            this.db.serialize(() => {
                this.db.run('BEGIN IMMEDIATE');
                this.db.get(
                    'SELECT balance FROM viewer_wallets WHERE viewer_id = ?',
                    [viewerId],
                    (selectError, row) => {
                        if (selectError) {
                            this.db.run('ROLLBACK');
                            reject(selectError);
                            return;
                        }
                        const balance = row ? row.balance : 0;
                        if (balance < amount) {
                            this.db.run('ROLLBACK');
                            reject(new Error('餘額不足'));
                            return;
                        }

                        this.db.run(
                            'UPDATE viewer_wallets SET balance = balance - ?, updated_at = CURRENT_TIMESTAMP WHERE viewer_id = ?',
                            [amount, viewerId],
                            updateError => {
                                if (updateError) {
                                    this.db.run('ROLLBACK');
                                    reject(updateError);
                                    return;
                                }
                                this.db.run(
                                    'INSERT INTO gift_transactions (viewer_id, broadcaster_id, gift_type, cost) VALUES (?, ?, ?, ?)',
                                    [viewerId, broadcasterId, giftType, amount],
                                    insertError => {
                                        if (insertError) {
                                            this.db.run('ROLLBACK');
                                            reject(insertError);
                                            return;
                                        }
                                        this.db.run('COMMIT', commitError => {
                                            if (commitError) {
                                                reject(commitError);
                                                return;
                                            }
                                            resolve(balance - amount);
                                        });
                                    }
                                );
                            }
                        );
                    }
                );
            });
        });
    }

    close() {
        return new Promise((resolve, reject) => {
            if (!this.db || !this.db.open) {
                resolve();
                return;
            }
            this.db.close(error => {
                if (error) {
                    reject(error);
                    return;
                }
                resolve();
            });
        });
    }
}

module.exports = Database;
