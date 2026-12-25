"""Local portrait-edge refinement. All masks are registered on the source clock."""
import cv2 as cv
import numpy as np


def smooth_plate(patch, region, edit):
    """Resample only observed paint, without flattening illumination ramps."""
    y,x = np.nonzero(region)
    if not len(x):
        return
    # Use the return to rank real samples, never as a colour source.
    # Mixing neighbours indiscriminately can push an exposure boundary
    # into the background or create a flat shelf along the mask edge.
    offsets = np.arange(-3,4)
    yy = (y[:,None,None]+offsets[None,:,None]).clip(0,region.shape[0]-1)
    xx = (x[:,None,None]+offsets).clip(0,region.shape[1]-1)
    bank = patch[yy,xx]
    diff = np.abs(bank[...,:3].astype(np.float32)-edit[y,x,None,None,:]).max(3)
    valid = (bank[...,3] > 190) & (diff < 36)
    weight = valid / (1+(diff/7)**4)
    count = weight.sum((1,2))
    rgb = (bank[...,:3]*weight[...,None]).sum((1,2)) / np.maximum(count[:,None],1e-6)
    better = (np.abs(rgb-edit[y,x]).max(1) < diff[:,3,3]) & (count > .15)
    patch[y[better],x[better],:3] = np.rint(rgb[better]).astype(np.uint8)


def finish_rim(ref, edit, pixels, patch, source, target, blocked, veto):
    # Narrow gaps between two independently resampled layers can expose the
    # source hair again. Require an existing repair and neighbouring evidence
    # for the background colour. Never use a generated exclusion as paint.
    fixed = patch[:, :, 3] > 0
    if not fixed.any():
        return 0
    near = cv.dilate(fixed.astype(np.uint8), np.ones((7, 7), np.uint8)) != 0
    delta = cv.absdiff(ref, edit).max(2)
    fringe = near & ~target & ~veto & ~fixed & (pixels < 200) & (delta > 12)
    # A smooth colour/exposure difference is not a broken hair. Extending
    # the opaque patch there would reveal the rectangular repair grid.
    detail = cv.absdiff(ref,cv.medianBlur(ref,5)).max(2)
    fringe &= source | (detail > 8)
    donors = fixed | (~source & ~target & ~veto & (delta < 26))
    colors = np.where(fixed[:, :, None], patch[:, :, :3], ref)
    weight = donors.astype(np.float32)
    count = cv.blur(weight, (9, 9))
    plate = cv.blur(colors*weight[:, :, None], (9, 9))/np.maximum(count[:, :, None], .001)
    holes = fringe & (np.abs(plate-edit).max(2) < 46) & (count > .18)
    patch[holes, :3] = plate[holes].clip(0, 255)
    patch[holes, 3] = 255
    smooth_plate(patch, fixed & source & blocked & ~target & ~veto, edit)

    # Underlap by one sample on the opaque side to avoid multiplying two
    # opposing soft edges. This uses only already-authorized return pixels.
    border = cv.dilate((fixed | holes).astype(np.uint8), np.ones((3, 3), np.uint8)) != 0
    pad = border & ~veto & ~blocked & (pixels > 210) & (patch[:, :, 3] == 0)
    patch[pad, :3] = edit[pad]
    patch[pad, 3] = 255

    # FFmpeg scales straight alpha. Bleed RGB (not alpha) into the transparent
    # margin so interpolation cannot sample black outside a repair.
    weight = patch[:, :, 3].astype(np.float32)/255
    rgb = cv.blur(patch[:, :, :3]*weight[:, :, None], (5, 5))
    norm = cv.blur(weight, (5, 5))
    margin = (weight == 0) & (norm > 0)
    patch[margin, :3] = (rgb[margin]/norm[margin, None]).clip(0, 255)
    # Continue the actual background ramp through the interpolation
    # margin. Averaging only opaque neighbours makes a staircase on
    # defocused highlights, even when the opacity boundary is exact.
    ramp = (norm > 0) & ~source & ~target & ~veto & (detail < 7) & (delta < 18)
    patch[ramp,:3] = ref[ramp]
    return int(holes.sum())


def detail_alpha(pixels, image, protected):
    """Guide the narrow transition by actual return detail, preserving hard exclusions."""
    h, w = pixels.shape
    if not pixels.any():
        return np.zeros((2*h, 2*w), np.uint8)
    alpha = cv.resize(pixels, (2*w, 2*h), interpolation=cv.INTER_LINEAR)
    guide = cv.resize(cv.cvtColor(image, cv.COLOR_BGR2GRAY), (2*w, 2*h)).astype(np.float32)
    # Local linear regression of opacity on luminance. Bound its influence
    # so a strong texture cannot create a new subject or erase an occluder.
    avg = lambda a: cv.blur(a, (5, 5))
    base = alpha.astype(np.float32)
    mean, opacity = avg(guide), avg(base)
    slope = (avg(guide*base)-mean*opacity)/(np.maximum(0, avg(guide*guide)-mean*mean)+64)
    guided = avg(slope)*guide + avg(opacity-slope*mean)
    band = (alpha > 0) & (alpha < 255)
    alpha[band] = (base[band]+np.clip(guided[band]-base[band], -36, 36)).clip(0, 255)
    alpha.reshape(h, 2, w, 2).transpose(0, 2, 1, 3)[protected] = 0
    return alpha


def refine_strands(ref, edit, pixels, patch, source, target, hard, view, aspect):
    """Fill thin source-only remnants with nearby, observed backdrop colours."""
    if view is None or not pixels.any():
        return 0
    cx, top, width = view
    height = width*aspect
    reach = max(2, min(7, round(.1*width)))
    y, x = np.ogrid[:source.shape[0], :source.shape[1]]
    zone = (abs(x-cx) < .78*width) & (y >= top-.12*height) & (y < top+.64*height)
    # Only follow a receding hair edge next to a confirmed replacement.
    vacated = zone & source & ~target & ((pixels > 190) | (patch[:,:,3] > 190))
    if not vacated.any():
        return 0
    size = (2*reach+1,)*2
    nearby = cv.dilate(vacated.astype(np.uint8), np.ones(size,np.uint8)) != 0
    free = ~source & ~target & ~hard
    delta = cv.absdiff(ref,edit).max(2)
    # A thin ridge is present only in the original, the return is smooth,
    # and the original background around it agrees with that empty area.
    ridge = cv.absdiff(ref,cv.medianBlur(ref,5)).max(2)
    smooth = cv.absdiff(edit,cv.blur(edit,(5,5))).max(2) < 9
    fringe = zone & nearby & free & smooth & (ridge >= 12) & (delta >= 13)
    fringe &= (pixels < 245) & (patch[:,:,3] == 0)
    if not fringe.any():
        return 0
    donors = (free & (delta < 12) & (ridge < 10)).astype(np.float32)
    mass = cv.blur(donors,(7,7))
    plate = cv.blur(ref*donors[:,:,None],(7,7))/np.maximum(mass[:,:,None],.001)
    take = fringe & (mass > .24) & (np.abs(plate-edit).max(2) < 18)
    patch[take,:3] = np.rint(plate[take]).clip(0,255)
    patch[take,3] = 255
    return int(take.sum())
