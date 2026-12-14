// SPDX-License-Identifier: GPL-2.0-or-later

import Clutter from 'gi://Clutter';
import St from 'gi://St';

// ms; time constant of the damping that fades the magnification in and out
const TAU = 70;

/**
 * Scales dock icons around the pointer, and makes room for them, the way the
 * macOS dock does.
 *
 * At rest every icon has a slot of its own size and the dock is exactly as
 * long as its icons. How much each icon grows depends only on how far the
 * pointer is from where that icon rests, so the wave of icons follows the
 * pointer exactly, with no lag, and moving along the dock never drags the
 * whole dock with it. The icons are laid out end to end at their grown size
 * and the row, like the backdrop behind it, grows evenly at both ends: while
 * the wave is wholly inside the dock its total length hardly changes, so the
 * ends stay still and only the icons around the pointer move.
 *
 * Only the strength of the effect is animated, as the pointer comes and goes.
 * Everything happens in one frame-synced callback. Icons and buttons are only
 * scaled and translated: paint-time transforms that never cause a relayout.
 * The buttons are moved and stretched along the dock with their icons, so
 * what is under the pointer is always what is drawn there.
 *
 * The backdrop alone is really resized, not scaled: a scale would distort
 * its rounded corners and its blur, and shell themes and other extensions
 * that dress the dock (Blur my Shell, Liquid Glass, ...) only see its
 * allocation, so they would not follow it. Its size affects nothing else.
 *
 * Items are `{button, slot, icon, dot, scale}`: `button` is the hit area,
 * moved and stretched along the dock, `icon` the actor that is scaled,
 * `dot` an actor in it that must not be stretched, `scale` the icon's
 * current scale.
 */
export class Magnifier {
    /** @param {Clutter.Actor} actor - any actor on the stage the dock is on */
    constructor(actor) {
        this._items = [];
        this._followers = [];
        this._stretchBackdrop = null;
        this._restActor = null;
        this._geometry = null;
        this._pointer = null;
        this._presence = 0;
        this._lastPointer = null;
        this._vertical = false;
        this._restScale = 1;
        this._range = 0;
        this._iconSize = 0;
        this._onFrame = null;

        this._ticker = new Clutter.Timeline({actor, duration: 1000, repeat_count: -1});
        this._ticker.connect('new-frame', () => this._tick());
    }

    destroy() {
        this._ticker.stop();
        this._ticker = null;
        this._items = [];
        this._followers = [];
        this._stretchBackdrop = null;
        this._restActor = null;
        this._onFrame = null;
    }

    /** @param {Function?} callback - called after every frame that moved something */
    setFrameCallback(callback) {
        this._onFrame = callback;
    }

    /**
     * @param {object} params
     * @param {boolean} params.vertical - whether the dock runs top to bottom
     * @param {number} params.restScale - icon scale away from the pointer; 1 disables magnification
     * @param {number} params.range - pointer distance, in pixels, at which the effect fades to nothing
     * @param {number} params.iconSize - length of an icon at rest along the dock, in pixels
     */
    configure({vertical, restScale, range, iconSize}) {
        this._vertical = vertical;
        this._restScale = restScale;
        this._range = range;
        this._iconSize = iconSize;
        this._resetBackdrop();
        this.invalidate();
    }

    /**
     * @param {Function} stretch - called as `stretch(start, extra)` to make
     *     what is drawn behind the icons start `start` pixels earlier along
     *     the dock and be `extra` pixels longer than at rest, so that it
     *     stays behind all of them
     * @param {Clutter.Actor} restActor - an actor exactly as long as the
     *     backdrop at rest, that is never stretched itself
     */
    setBackdrop(stretch, restActor) {
        this._stretchBackdrop = stretch;
        this._restActor = restActor;
        this._resetBackdrop();
    }

    /**
     * @param {object[]} items - see the class description
     * @param {Clutter.Actor[]} followers - other actors in the dock, such as
     *     separators, that are pushed along with the icons around them
     */
    setItems(items, followers = []) {
        this._items = items;
        for (const {button} of items)
            button.set_pivot_point(0.5, 0.5);
        this._followers = followers;
        this.invalidate();
        this._start();
    }

    /** Forget cached geometry; call whenever the dock is laid out again. */
    invalidate() {
        this._geometry = null;
    }

    /** @param {number?} coordinate - along the dock's axis; null when the pointer left */
    setPointer(coordinate) {
        this._pointer = coordinate;
        // The wave stays where the pointer last was while it fades out.
        if (coordinate !== null)
            this._lastPointer = coordinate;
        this._start();
    }

    /**
     * Moves icons aside along the dock, on top of the spread: each item's
     * `shift` is where it should be, in pixels, and it glides there. Used to
     * make room while a pinned app is dragged to a new place.
     */
    refresh() {
        this._start();
    }

    /** Drops every shift at once, for when the icons have just been reordered. */
    resetShifts() {
        for (const item of this._items) {
            item.shift = 0;
            item.shiftNow = 0;
        }
        this.invalidate();
        this._start();
    }

    _start() {
        if (this._ticker && !this._ticker.is_playing())
            this._ticker.start();
    }

    _resetBackdrop() {
        this._stretchBackdrop?.(0, 0);
    }

    // Start and length along the dock, in the parent's coordinates, from the
    // allocation: what the actor is transformed to does not count.
    _along(actor) {
        const box = actor.get_allocation_box();
        return this._vertical
            ? [box.y1, box.y2 - box.y1]
            : [box.x1, box.x2 - box.x1];
    }

    // Where the parent of the icons is on screen along the dock, right now:
    // the dock may be sliding in or out.
    _origin() {
        const parent = this._items[0]?.button.get_parent();
        if (!parent)
            return 0;
        const [x, y] = parent.get_transformed_position();
        return this._vertical ? y : x;
    }

    // Where everything rests along the dock axis. Only changes on relayout,
    // so it is cached.
    _getGeometry() {
        if (!this._geometry) {
            const measured = [...this._items.map(({button}) => button), ...this._followers];
            if (measured.some(actor => !actor.has_allocation()) ||
                !this._restActor?.has_allocation())
                return null;

            this._geometry = {
                spans: this._items.map(({button}) => {
                    const [start, length] = this._along(button);
                    return {start, length, center: start + length / 2};
                }),
                followers: this._followers.map(actor => {
                    const [start, length] = this._along(actor);
                    return start + length / 2;
                }),
                length: this._vertical ? this._restActor.height : this._restActor.width,
            };
        }
        return this._geometry;
    }

    _translate(actor, offset) {
        if (this._vertical)
            actor.translation_y = offset;
        else
            actor.translation_x = offset;
    }

    _tick() {
        const rest = this._restScale;
        const geometry = this._getGeometry();
        const pointing = this._pointer !== null && rest !== 1 && geometry !== null;

        // Exponential damping: each frame covers a fixed fraction of the
        // remaining distance, scaled by the real frame time so the motion is
        // the same at 60 and 144 Hz and has no start-up delay.
        const elapsed = Math.min(this._ticker.get_delta() || 16, 50);
        const blend = St.Settings.get().enable_animations
            ? 1 - Math.exp(-elapsed / TAU)
            : 1;

        let settled = true;

        // Only the strength of the effect is animated; the wave itself is
        // wherever the pointer is, at once.
        const presenceTarget = pointing ? 1 : 0;
        let presence = this._presence + (presenceTarget - this._presence) * blend;
        if (Math.abs(presenceTarget - presence) < 0.002)
            presence = presenceTarget;
        else
            settled = false;
        this._presence = presence;

        const where = this._pointer ?? this._lastPointer;
        const local = where === null || !geometry
            ? null
            : where - this._origin();

        for (let i = 0; i < this._items.length; i++) {
            const item = this._items[i];

            // Raised cosine falloff: smooth at the peak and at the edge of
            // the range, so icons rise and sink like a wave under the pointer.
            let scale = rest;
            if (local !== null && presence > 0) {
                const distance = Math.abs(local - geometry.spans[i].center);
                if (distance < this._range) {
                    scale += (1 - rest) * presence *
                        Math.cos(distance / this._range * Math.PI / 2) ** 2;
                }
            }
            item.scale = scale;

            // Moving aside while an app is dragged glides with the same damping.
            const shiftTarget = item.shift ?? 0;
            let shift = (item.shiftNow ?? 0) + (shiftTarget - (item.shiftNow ?? 0)) * blend;
            if (Math.abs(shiftTarget - shift) < 0.5)
                shift = shiftTarget;
            else
                settled = false;
            item.shiftNow = shift;
        }

        if (geometry)
            this._spread(geometry);
        else
            this._scaleOnly();

        this._onFrame?.();

        // Nothing left to animate: stop until something changes again.
        if (settled)
            this._ticker.stop();
    }

    // Before the first layout there is nothing to measure; just scale.
    _scaleOnly() {
        for (const item of this._items)
            item.icon.set_scale(item.scale, item.scale);
    }

    // Stretches a button along the dock by `stretch`, and undoes that for
    // what is inside it, so only its hit area grows with the icon.
    _stretch(item, stretch) {
        const {button, icon, dot, scale} = item;
        if (this._vertical) {
            button.set_scale(1, stretch);
            icon.set_scale(scale, scale / stretch);
            dot?.set_scale(1, 1 / stretch);
        } else {
            button.set_scale(stretch, 1);
            icon.set_scale(scale / stretch, scale);
            dot?.set_scale(1 / stretch, 1);
        }
    }

    // Lays the icons out end to end at their current size, the row centred
    // where it rests, and stretches the backdrop to match.
    _spread({spans, followers, length}) {
        // How much longer than at rest each icon is right now.
        const gains = this._items.map(({scale}) =>
            (scale / this._restScale - 1) * this._iconSize);
        const total = gains.reduce((sum, gain) => sum + gain, 0);

        // The length gained before a point of the resting dock: icons wholly
        // before it count in full, the one it is in counts in proportion.
        const gainedBefore = position => {
            let sum = 0;
            for (let i = 0; i < spans.length; i++) {
                const {start, length: span} = spans[i];
                if (position >= start + span)
                    sum += gains[i];
                else if (position > start)
                    sum += gains[i] * (position - start) / span;
            }
            return sum;
        };

        // Half of what was gained goes out at each end.
        let before = 0;
        for (let i = 0; i < this._items.length; i++) {
            const item = this._items[i];
            const span = spans[i].length;
            this._stretch(item, span > 0 ? (span + gains[i]) / span : 1);
            this._translate(item.button,
                before + gains[i] / 2 - total / 2 + (item.shiftNow ?? 0));
            before += gains[i];
        }
        for (let i = 0; i < this._followers.length; i++)
            this._translate(this._followers[i], gainedBefore(followers[i]) - total / 2);

        // Half of what was gained goes out at each end, as for the icons.
        if (length > 0)
            this._stretchBackdrop?.(-total / 2, total);
    }
}
