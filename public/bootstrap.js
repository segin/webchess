/* global WebChessClient */
// Starts the WebChess client once its scripts have loaded and reveals the
// main menu. Kept out of index.html so the Content-Security-Policy can
// forbid inline scripts. (Caching needs no busting: the server sends
// "Cache-Control: max-age=0, must-revalidate" with ETags for these files.)
(function () {
    let webChessInitialized = false;

    function updateLoadingStatus(message) {
        const statusElement = document.getElementById('loading-status');
        if (statusElement) {
            statusElement.textContent = message;
        }
        console.log('Loading:', message);
    }

    function showMainMenu() {
        document.getElementById('loading-screen').classList.add('hidden');
        document.getElementById('main-menu').classList.remove('hidden');
        console.log('WebChess fully loaded and ready!');
    }

    function initializeWebChess() {
        if (webChessInitialized) return;
        updateLoadingStatus('Checking game components...');

        if (typeof WebChessClient === 'function' && typeof ChessAI === 'function') {
            updateLoadingStatus('Starting game client...');
            try {
                webChessInitialized = true;
                new WebChessClient();
                updateLoadingStatus('Loading complete!');
                setTimeout(showMainMenu, 500); // Brief delay to show completion
            } catch (error) {
                console.error('Error initializing WebChessClient:', error);
                updateLoadingStatus('Error loading game. Please refresh.');
            }
        } else {
            updateLoadingStatus('Loading game engine...');
            setTimeout(initializeWebChess, 200);
        }
    }

    // Global error handling
    window.addEventListener('error', (e) => {
        console.error('JavaScript Error:', e.filename, e.lineno, e.error);
    });

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initializeWebChess);
    } else {
        initializeWebChess();
    }
}());
